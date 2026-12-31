<script setup lang="ts">
import { computed } from 'vue';
import type { CrossSiteWorkflowView } from 'chrome-mcp-shared';
import { teamSources, workflowPreviewSteps, type BoardCard } from '../board-items';
import { useOptionsI18n } from '../i18n';
import BoardLandscape from './BoardLandscape.vue';
import ProviderBrandIcon from './ProviderBrandIcon.vue';
import GatewayDevice from './GatewayDevice.vue';
import BoardResearchPages from './BoardResearchPages.vue';
import SiteIcon from './SiteIcon.vue';

const props = defineProps<{
  card: BoardCard;
  title: string;
  providers: string[];
  pinned: boolean;
  chapter?: number;
  restart?: number;
  still?: boolean;
  workflow?: CrossSiteWorkflowView;
}>();
const { t } = useOptionsI18n();
const art = computed(() =>
  props.card.workflowId || props.card.guide === 'workflow'
    ? 'flow'
    : props.card.guide === 'gateway'
      ? 'gateway'
      : props.card.guide === 'team'
        ? 'research'
        : props.card.category,
);
const steps = computed(() => workflowPreviewSteps(props.workflow?.steps));
const nodeCount = computed(() => (props.card.guide ? 3 : steps.value.length));
</script>

<template>
  <span
    class="bp-mini bp-window"
    :data-category="art"
    :data-chapter="chapter"
    :data-example="card.guide"
    aria-hidden="true"
  >
    <span class="bp-winhead">
      <span v-if="art === 'research'" class="bp-tabs">
        <span
          v-for="(source, index) in teamSources"
          :key="source.domain"
          :class="{ current: chapter === index, collected: index < (chapter ?? 0) }"
        >
          <SiteIcon :site="source" />
          <i-lucide-check class="bp-source-mark" />
          <span class="bp-tab-label"
            ><strong>{{ source.name }}</strong></span
          >
        </span>
        <span :class="{ current: chapter === 3 }"
          ><i-lucide-file-pen-line /><span class="bp-tab-label"
            ><strong>{{ t('boardOutline') }}</strong></span
          ></span
        >
      </span>
      <span v-else class="bp-app" :class="art">
        <SiteIcon
          v-if="card.domain && !card.guide && art !== 'flow' && art !== 'note'"
          :site="{ domain: card.domain, name: title }"
        />
        <template v-else-if="art === 'note'">小红书</template>
        <i-lucide-workflow v-else-if="art === 'flow'" />
        <i-lucide-server v-else-if="art === 'gateway'" />
        <i-lucide-file-text v-else-if="art === 'extract' || art === 'doc'" />
        <i-lucide-git-branch v-else-if="art === 'code'" />
        <i-lucide-message-circle v-else-if="art === 'social'" />
        <i-lucide-globe v-else />
      </span>
      <strong v-if="art !== 'research'">{{ title }}</strong>
      <span v-if="card.guide === 'team'" class="bp-demo-label"
        ><i /><i /><i />{{ t('boardDemoBadge') }}</span
      >
      <span v-else-if="pinned" class="bp-pin"><i-lucide-pin /></span>
      <span v-else-if="card.entries && card.entries.length > 1" class="bp-win-count"
        ><i-lucide-layers />{{ card.entries.length }}</span
      >
      <span v-else class="bp-ell"><i /><i /><i /></span>
    </span>
    <BoardResearchPages
      v-if="art === 'research'"
      :chapter="chapter ?? 0"
      :restart="restart"
      :still="still"
    />
    <span v-else-if="art === 'note'" class="bp-art bp-photos">
      <span v-for="index in 3" :key="index" class="bp-shot"
        ><BoardLandscape :scene="index - 1"
      /></span>
      <span v-if="card.status === 'needs_handoff'" class="bp-lock"><i-lucide-lock-keyhole /></span>
    </span>
    <span v-else-if="art === 'search'" class="bp-art bp-mini-query">
      <svg class="bp-web-line" viewBox="0 0 200 100" preserveAspectRatio="none" fill="none">
        <g stroke="#329af7" stroke-linecap="round" stroke-width="1.9">
          <path opacity=".5" d="M34 19C74 19 70 50 111 50M34 81C74 81 70 50 111 50M34 50H111" />
          <path
            v-for="(path, index) in [
              'M34 19C74 19 70 50 111 50',
              'M34 50H111',
              'M34 81C74 81 70 50 111 50',
            ]"
            :key="path"
            :d="path"
            class="bp-ray"
            :style="{ '--i': index }"
          />
        </g>
        <circle cx="102" cy="50" r="6" fill="#85c9ff" opacity=".35" />
        <circle cx="102" cy="50" r="3" fill="#159aff" />
      </svg>
      <span
        v-for="index in 3"
        :key="index"
        class="bp-source"
        :style="{ top: 19 + (index - 1) * 31 + '%' }"
      >
        <ProviderBrandIcon v-if="providers[index - 1]" :provider="providers[index - 1]" compact />
        <i-lucide-globe v-else />
      </span>
      <span class="bp-page"><i /><i /><i /><i /></span>
      <span class="bp-citation" v-if="card.guide"><i-lucide-link-2 /></span>
    </span>
    <span v-else-if="art === 'gateway'" class="bp-art bp-gateway">
      <span class="bp-link-node"><i-lucide-app-window /></span>
      <span class="bp-wire"><i /></span>
      <GatewayDevice :is-live="false" :is-busy="false" />
      <span class="bp-wire"><i /></span>
      <span class="bp-link-node"><i-lucide-shield-check /></span>
    </span>
    <span v-else-if="art === 'flow'" class="bp-art bp-flow">
      <span
        v-for="index in nodeCount"
        :key="index"
        :data-state="steps[index - 1]?.siteRestricted ? 'blocked' : steps[index - 1]?.status"
        :class="{ 'is-chapter': index - 1 === chapter }"
      >
        <i-lucide-puzzle v-if="steps[index - 1]?.pluginId" />
        <i-lucide-globe v-else-if="index === 1" /><i-lucide-scan-text
          v-else-if="index === 2"
        /><i-lucide-file-text v-else />
        <small v-if="steps[index - 1]" class="bp-stamp">
          <i-lucide-lock-keyhole v-if="steps[index - 1].siteRestricted" />
          <i-lucide-check v-else-if="steps[index - 1].status === 'completed'" />
          <i-lucide-pause v-else-if="steps[index - 1].status === 'blocked'" />
          <i-lucide-alert-circle v-else-if="steps[index - 1].status === 'failed'" />
          <i-lucide-clock v-else />
        </small>
        <b v-if="card.guide && index < nodeCount" />
        <em v-if="steps[index - 1]">{{
          steps[index - 1].siteRestricted ? t('boardRestrictedStep') : steps[index - 1].label
        }}</em>
      </span>
    </span>
    <span v-else-if="art === 'social'" class="bp-art bp-social">
      <b>{{ card.title }}</b
      ><span class="bp-strokes"><i /><i /><i /></span>
      <span><i-lucide-message-circle /><i-lucide-heart /><i-lucide-bookmark /></span>
    </span>
    <span v-else class="bp-art bp-doc" :class="{ 'bp-code': art === 'code' }">
      <i-lucide-git-branch v-if="art === 'code'" />
      <BoardLandscape v-else :scene="3" />
      <span class="bp-strokes"><i /><i /><i /><i /></span>
      <span class="bp-leaves" v-if="card.guide === 'extract'"><i /><i /><i /></span>
    </span>
  </span>
</template>

<style scoped>
.bp-window {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  gap: 3.4cqi;
  padding: 5cqi 5.2cqi;
  background: var(--surface-raised);
  border: 1px solid var(--site-border, color-mix(in srgb, var(--line), var(--ink-tertiary) 12%));
  border-radius: inherit;
  overflow: hidden;
  box-shadow:
    0 2px 3px #2437580c,
    0 11px 18px -7px #24375814,
    0 21px 48px -15px var(--site-halo, color-mix(in srgb, var(--tint) 19%, transparent));
  --mist: light-dark(#e5ebf2, #354050);
}
.bp-winhead {
  display: flex;
  align-items: center;
  gap: 3.2cqi;
  font-size: clamp(11px, 5.75cqi, 15px);
  line-height: 1.16;
  letter-spacing: -0.018em;
  flex-shrink: 0;
}
.bp-tabs,
.bp-tabs > span {
  display: flex;
  align-items: center;
}
.bp-tabs {
  --site-icon-size: clamp(14px, 6.3cqi, 23px);
  gap: 2cqi;
  min-width: 0;
  font-size: clamp(11px, 4.1cqi, 15px);
}
.bp-tabs > span {
  position: relative;
  opacity: 0.58;
  scale: 0.81;
  transform-origin: left center;
  transition:
    scale 0.48s var(--spring),
    opacity 0.36s var(--arc);
}
.bp-tabs > .current {
  opacity: 1;
  scale: 1;
}
.bp-tabs > .collected {
  opacity: 0.92;
}
.bp-tabs svg {
  width: var(--site-icon-size);
  height: var(--site-icon-size);
  color: var(--accent-text);
}
.bp-tabs .bp-source-mark {
  position: absolute;
  bottom: -16%;
  left: calc(var(--site-icon-size) * 0.61);
  width: 0.95em;
  height: 0.95em;
  border-radius: 50%;
  border: 1.5px solid var(--surface-raised);
  color: white;
  stroke-width: 3.5;
  background: #008569;
  transform: translateY(2px) scale(0.55);
  opacity: 0;
  transition:
    opacity 0.17s var(--arc),
    transform 0.24s var(--arc);
}
.collected .bp-source-mark {
  transform: none;
  opacity: 1;
  transition:
    opacity 0.2s 0.18s var(--arc),
    transform 0.4s 0.18s var(--spring);
}
.bp-tab-label {
  display: grid;
  grid-template-columns: 0fr;
  opacity: 0;
  overflow: clip;
  transition:
    grid-template-columns 0.48s 0.07s var(--arc),
    opacity 0.12s var(--arc);
}
.current .bp-tab-label {
  grid-template-columns: 1fr;
  opacity: 1;
  transition-delay: 0.07s, 0.29s;
}
.bp-tabs .bp-tab-label strong {
  min-width: 0;
  text-indent: 1.7cqi;
  text-overflow: clip;
}
@container mini (max-width: 172px) {
  .bp-tab-label {
    display: none;
  }
}
@container mini (max-width: 216px) {
  .bp-tabs .bp-source-mark,
  .bp-demo-label i {
    display: none;
  }
}
@container mini (max-width: 280px) {
  .bp-tabs {
    gap: 1.2cqi;
  }
  .bp-window[data-category='research'] .bp-winhead {
    gap: 3px;
  }
  .bp-window[data-category='research'] .bp-demo-label {
    font-size: clamp(8px, 4.7cqi, 10px);
  }
}
.bp-winhead strong,
.bp-social b {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-weight: 620;
}
.bp-app {
  flex: none;
  display: grid;
  place-items: center;
  width: clamp(18px, 11cqi, 30px);
  aspect-ratio: 1;
  border-radius: 32%;
  font-size: clamp(12px, 7.3cqi, 20px);
  background: color-mix(in srgb, var(--accent) 9%, var(--surface-raised));
  color: var(--accent-text);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, currentColor 12%, transparent);
}
.bp-app .site-icon {
  --site-icon-size: 100%;
  background: var(--site-accent-soft, var(--surface-sunken));
  box-shadow: none;
}
.bp-app svg {
  width: 68%;
  height: 68%;
  stroke-width: 1.9;
}
.bp-app:is(.extract, .flow, .gateway) {
  color: light-dark(#008572, #38cfb7);
  background: color-mix(in srgb, #16c599 9%, var(--surface-raised));
}
.bp-app.note {
  background: #ff234b;
  font-size: clamp(6px, 2.86cqi, 9px);
  letter-spacing: -0.08em;
  color: white;
  font-weight: 750;
  white-space: nowrap;
}
.bp-ell,
.bp-win-count,
.bp-demo-label,
.bp-pin {
  display: flex;
  align-items: center;
  gap: 3px;
  margin-left: auto;
  font-weight: 500;
  font-size: clamp(10px, 4cqi, 12px);
  white-space: nowrap;
  color: var(--ink-secondary);
}
.bp-pin {
  color: light-dark(#008675, #45d9bf);
}
.bp-ell i {
  width: clamp(2px, 1.8cqi, 4.5px);
  aspect-ratio: 1;
  border-radius: 50%;
  background: var(--line-strong);
}
.bp-win-count svg,
.bp-pin svg {
  width: 1.14em;
  height: 1.14em;
}
.bp-demo-label {
  gap: 2px;
}
.bp-demo-label i {
  height: 9px;
  width: 2px;
  background: var(--accent);
  border-radius: 3px;
  animation: wave 1.16s ease-in-out infinite;
}
.bp-demo-label i:nth-child(2) {
  animation-delay: -0.72s;
}
.bp-demo-label i:last-child {
  animation-delay: -0.3s;
  margin-right: 4px;
}
.bp-art {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
}
.bp-photos {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  grid-template-rows: minmax(0, 1fr);
  gap: 2.6cqi;
}
.bp-shot,
.bp-doc > svg {
  height: 100%;
  border-radius: clamp(5px, 3.4cqi, 12px);
  overflow: hidden;
}
.bp-shot svg {
  display: block;
  width: 100%;
  height: 100%;
}
.bp-lock {
  position: absolute;
  bottom: 4%;
  right: 2%;
  padding: 6px;
  display: grid;
  background: var(--surface-raised);
  color: var(--warning-text);
  border-radius: 50%;
}
.bp-lock svg {
  height: 16px;
  width: 16px;
}
.bp-mini-query,
.bp-doc,
.bp-flow,
.bp-gateway {
  border-radius: 4cqi;
  background: linear-gradient(
    116deg,
    var(--surface-sunken),
    color-mix(in srgb, var(--surface-sunken) 44%, var(--surface-raised))
  );
  overflow: hidden;
}
.bp-web-line {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
}
.bp-ray {
  stroke: var(--accent);
  stroke-dasharray: 13 80;
  stroke-dashoffset: calc(-14px * var(--i));
}
.bp-source {
  position: absolute;
  display: grid;
  place-items: center;
  height: 25%;
  width: auto;
  aspect-ratio: 1;
  left: 8%;
  transform: translateY(-50%);
  background: #fff;
  border-radius: 30%;
  box-shadow:
    0 1px 3px #23375a11,
    0 3px 7px #23375a0f,
    inset 0 0 0 0.8px #263d6814;
  color: #44628a;
}
.bp-source :is(svg, .provider-brand) {
  width: 80%;
  height: 80%;
}
.bp-page {
  position: absolute;
  right: 10%;
  top: 16%;
  width: 33%;
  bottom: 15%;
  border-radius: 3cqi;
  background: var(--surface-raised);
  box-shadow:
    0 1px 2px #203d600a,
    0 5px 11px #203d601a;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  flex-direction: column;
  gap: 10%;
  padding-inline: 5%;
}
.bp-page i,
.bp-strokes i {
  height: 5.5%;
  min-height: 2px;
  border-radius: 3px;
  display: block;
  background: var(--mist);
  width: 100%;
}
.bp-page i:first-child {
  height: 9%;
  margin-bottom: 9%;
  width: 74%;
  background: #2697ff;
}
.bp-page i:last-child,
.bp-strokes i:last-child {
  width: 58%;
}
.bp-doc {
  gap: 4cqi;
  align-items: center;
  padding: 4cqi;
}
.bp-doc > svg {
  width: 40%;
  flex: none;
  border-radius: 2.7cqi;
}
.bp-strokes {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  justify-content: center;
  gap: 11%;
  height: 100%;
  flex: 1;
  min-height: 0;
  min-width: 0;
}
.bp-strokes i:first-child {
  width: 77%;
  height: 8%;
  background: #009e89;
  margin-bottom: 8%;
}
.bp-strokes i:nth-child(3) {
  width: 88%;
}
.bp-code > svg {
  width: 26%;
  height: 74%;
  color: var(--success-fill);
}
.bp-code i:nth-child(3) {
  background: #10bc8880;
}
.bp-code i:nth-child(4) {
  background: #ff755c77;
}
.bp-social {
  flex-direction: column;
  gap: 7%;
  font-size: clamp(10px, 5.8cqi, 16px);
}
.bp-social i:first-child {
  background: var(--mist);
  margin: 0;
}
.bp-social span:last-child {
  display: flex;
  gap: 4cqi;
  color: var(--ink-tertiary);
}
.bp-social svg {
  width: 1em;
  height: 1em;
}
.bp-social svg:last-child {
  margin-left: auto;
}
.bp-citation {
  position: absolute;
  right: 5%;
  bottom: 9%;
  width: 11%;
  aspect-ratio: 1;
  display: grid;
  place-items: center;
  border-radius: 50%;
  background: var(--accent);
  color: white;
  box-shadow: 0 2px 6px #1080ff40;
  opacity: 0;
  scale: 0.45;
  transition:
    opacity 0.25s var(--arc),
    scale 0.5s var(--spring);
}
.bp-citation svg {
  width: 69%;
  height: 69%;
}
[data-chapter='2'] .bp-citation {
  opacity: 1;
  scale: 1;
}
.bp-leaves {
  position: absolute;
  inset: auto 6% 9% auto;
  display: flex;
  gap: 1.3cqi;
}
.bp-leaves i {
  width: 2cqi;
  height: 2cqi;
  border-radius: 100%;
  background: var(--line-strong);
  transition:
    background 0.32s var(--arc),
    scale 0.35s var(--spring);
}
[data-chapter='0'] .bp-leaves i:first-child,
[data-chapter='1'] .bp-leaves i:nth-child(2),
[data-chapter='2'] .bp-leaves i:last-child {
  scale: 1.28;
  background: #00a58d;
}
.bp-gateway {
  align-items: center;
  justify-content: center;
  gap: 0;
}
.bp-gateway :deep(.bp-art-box) {
  width: 40%;
  height: 100%;
}
.bp-gateway :deep(.bp-rig) {
  --lamp: #379bff;
  filter: none;
}
.bp-gateway :deep(.bp-rig > svg) {
  max-width: 100%;
}
.bp-wire {
  position: relative;
  width: 10%;
  border-top: 1px dashed #7bb1d2;
}
.bp-wire i,
.bp-flow b {
  position: absolute;
  top: 50%;
  left: 0;
  width: 2.4cqi;
  height: 2.4cqi;
  translate: -50% -50%;
  opacity: 0;
  border-radius: 50%;
  background: #13a58e;
  box-shadow: 0 0 2.8cqi 0.3cqi #07bc9f73;
}
.bp-link-node,
.bp-flow span {
  position: relative;
  display: grid;
  place-items: center;
  background: var(--surface-raised);
  border-radius: 30%;
  width: 20%;
  aspect-ratio: 1;
  z-index: 1;
  box-shadow:
    0 3px 7px #23375a18,
    inset 0 0 0 1px var(--line);
  transition:
    scale 0.46s var(--spring),
    background-color 0.36s var(--arc),
    color 0.3s var(--arc),
    box-shadow 0.35s var(--arc);
}
.bp-link-node {
  width: 16%;
  color: var(--accent-text);
}
.bp-link-node:last-child {
  color: light-dark(#008675, #45d9bf);
}
.bp-flow {
  align-items: center;
  justify-content: space-evenly;
  color: light-dark(#008675, #45d9bf);
}
.bp-flow:has(span:nth-child(2))::before {
  position: absolute;
  content: '';
  left: 24%;
  right: 24%;
  border-top: 1px dashed currentColor;
  opacity: 0.5;
}
.bp-flow b {
  left: 100%;
}
.bp-flow span:is([data-state='blocked'], [data-state='failed']) {
  color: var(--warning-text);
}
.bp-flow span[data-state='failed'] {
  color: var(--danger-text);
}
.bp-flow span[data-state='running'],
.bp-flow .is-chapter,
[data-chapter='0'] .bp-link-node:first-child,
[data-chapter='1'] .bp-link-node:last-child {
  background: #008675;
  color: white;
  scale: 1.09;
  box-shadow:
    0 0 0 1.7cqi #18bc9b21,
    0 4px 14px #08826333;
}
.bp-flow svg,
.bp-link-node svg {
  width: 52%;
  height: 52%;
}
.bp-flow em {
  position: absolute;
  top: 112%;
  max-width: 144%;
  font: 500 clamp(10px, 4.1cqi, 13px)/1.3 var(--font-sans);
  color: var(--ink-secondary);
  text-overflow: ellipsis;
  white-space: nowrap;
  overflow: hidden;
}
.bp-flow:has(em) {
  padding-bottom: 7%;
}
.bp-flow .bp-stamp {
  display: grid;
  place-items: center;
  position: absolute;
  bottom: -6%;
  right: -8%;
  width: 38%;
  aspect-ratio: 1;
  border: 1px solid var(--surface-raised);
  color: white;
  background: var(--ink-tertiary);
  border-radius: 50%;
}
.bp-stamp svg {
  width: 70%;
  height: 70%;
  stroke-width: 3;
}
[data-state='completed'] .bp-stamp {
  background: var(--success-fill);
}
[data-state='blocked'] .bp-stamp {
  background: var(--warning-fill);
}
[data-state='failed'] .bp-stamp {
  background: var(--danger-fill);
}
[data-state='running'] .bp-stamp {
  background: var(--accent);
}
.bp-window:is([data-pulse], [data-example='search']) .bp-ray {
  animation: signal 2.45s var(--arc) calc(0.18s * var(--i)) infinite;
}
.bp-window[data-example='search']:not([data-chapter]):not(:hover) .bp-ray {
  animation-duration: 4.9s;
}
.bp-window[data-chapter='1'] .bp-page,
.bp-window[data-example='search']:hover:not([data-chapter]) .bp-page {
  animation: merge 0.85s var(--arc);
}
.bp-window .bp-strokes i {
  transform-origin: left;
}
.bp-window[data-chapter='2'] .bp-doc .bp-strokes i,
.bp-window[data-example='extract']:hover:not([data-chapter]) .bp-strokes i {
  animation: read 0.72s var(--arc) both;
}
.bp-window[data-pulse] .bp-doc .bp-strokes i {
  animation: scan 2.8s var(--arc) infinite;
}
.bp-window .bp-doc .bp-strokes i:nth-child(2) {
  animation-delay: 0.09s;
}
.bp-window .bp-doc .bp-strokes i:nth-child(3) {
  animation-delay: 0.18s;
}
.bp-window .bp-doc .bp-strokes i:nth-child(4) {
  animation-delay: 0.27s;
}
.bp-window[data-chapter='1'] .bp-doc > svg {
  animation: follow 0.8s var(--arc);
}
.bp-window:is([data-chapter='0'], [data-chapter='2']) .bp-wire i,
.bp-window[data-example='gateway']:hover:not([data-chapter]) .bp-wire i {
  animation: transfer 0.9s var(--arc) both;
}
.bp-window .bp-wire:nth-last-child(2) i {
  animation-delay: 0.43s;
}
.bp-window[data-chapter='2'] .bp-wire i {
  animation-direction: reverse;
}
.bp-window[data-chapter='2'] .bp-wire:nth-child(2) i {
  animation-delay: 0.43s;
}
.bp-window[data-chapter='2'] .bp-wire:nth-last-child(2) i {
  animation-delay: 0s;
}
[data-chapter='0'] .bp-flow span:first-child b,
[data-chapter='1'] .bp-flow span:nth-child(2) b,
[data-example='workflow']:hover:not([data-chapter]) .bp-flow b {
  animation: transfer 1.12s 0.36s var(--arc) both;
}
[data-example='workflow']:hover:not([data-chapter]) .bp-flow span:nth-child(2) b {
  animation-delay: 1.08s;
}
[data-example='workflow']:hover:not([data-chapter]) .bp-flow span {
  animation: highlight 0.96s var(--arc);
}
[data-example='workflow']:hover:not([data-chapter]) .bp-flow span:nth-child(2) {
  animation-delay: 0.68s;
}
[data-example='workflow']:hover:not([data-chapter]) .bp-flow span:nth-child(3) {
  animation-delay: 1.4s;
}
@keyframes wave {
  0%,
  100% {
    transform: scaleY(0.42);
  }
  50% {
    transform: scaleY(1);
  }
}
@keyframes signal {
  to {
    stroke-dashoffset: -93px;
  }
}
@keyframes merge {
  0%,
  100% {
    transform: none;
  }
  40% {
    transform: translateX(-9%) rotate(-5deg) scale(0.93);
  }
  72% {
    transform: translateX(2%) rotate(2deg) scale(1.04);
  }
}
@keyframes read {
  from {
    transform: scaleX(0.14);
    opacity: 0.28;
  }
  to {
    transform: scaleX(1);
    opacity: 1;
  }
}
@keyframes follow {
  0%,
  100% {
    transform: none;
    opacity: 1;
  }
  44% {
    transform: translateY(-9%) scale(0.92);
    opacity: 0.3;
  }
  46% {
    transform: translateY(10%) scale(0.92);
    opacity: 0.3;
  }
}
@keyframes highlight {
  0%,
  100% {
    transform: scale(1);
  }
  38% {
    background-color: #008675;
    color: #fff;
    transform: scale(1.1);
  }
}
@keyframes transfer {
  0% {
    opacity: 0;
  }
  24%,
  75% {
    opacity: 1;
  }
  100% {
    transform: translateX(8.9cqi);
    opacity: 0;
  }
}
@keyframes scan {
  0%,
  76%,
  100% {
    transform: scaleX(1);
  }
  42% {
    transform: scaleX(0.57);
  }
}
@container mini (max-width:158px) {
  .bp-winhead {
    gap: 4px;
    font-size: 10px;
  }
  .bp-ell {
    display: none;
  }
  .bp-win-count {
    font-size: 9px;
  }
  .bp-window {
    padding: 5px;
    gap: 4px;
  }
  .bp-app {
    width: 15px;
  }
  .bp-demo-label i {
    display: none;
  }
}
</style>
