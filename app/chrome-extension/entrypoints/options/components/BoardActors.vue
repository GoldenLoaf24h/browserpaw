<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { OverviewCanvasActorView } from 'chrome-mcp-shared';
import { teamScenes, teamSources, teamReaction, type BoardCard } from '../board-items';
import { retrySymbols } from '../../../utils/agent-cursor-copy';
import { useOptionsI18n } from '../i18n';

const props = defineProps<{ card: BoardCard; frame: number; restart?: number; activity: string }>();
const { t } = useOptionsI18n();
const demo = computed(() => props.card.guide === 'team');
const scene = computed(() => teamScenes[props.frame] ?? teamScenes[0]);
const reaction = computed(() => {
  if (!demo.value || scene.value.phase === 'done') return null;
  return teamReaction();
});
const actors = computed(() => {
  if (demo.value)
    return teamSources.map((actor, index) => {
      const place = (index + teamSources.length - scene.value.actor) % teamSources.length;
      return {
        ...actor,
        id: actor.label,
        place,
        phase:
          place === 0
            ? scene.value.phase
            : reaction.value?.place === place
              ? reaction.value.phase
              : 'reading',
        caption: place === 0 ? t(scene.value.caption) : '',
      };
    });
  const { actors: crew = [], actorLabel, actorPhase, actorId, actorColor } = props.card;
  const actors = crew.length
    ? [...crew].sort(
        (first, second) => Number(second.role === 'primary') - Number(first.role === 'primary'),
      )
    : actorLabel
      ? [
          {
            label: actorLabel,
            agentId: actorId || actorLabel,
            color: actorColor || '#159aff',
            phase: actorPhase,
          },
        ]
      : [];
  return actors.slice(0, 3).map((actor, place) => ({
    id: actor.agentId,
    label: actor.label,
    color: actor.color,
    phase: pose(actor.phase, place),
    place,
    caption: place === 0 ? props.activity : '',
  }));
});
function pose(phase: OverviewCanvasActorView['phase'] | undefined, place: number) {
  if (!place && ['blocked', 'needs_handoff'].includes(props.card.status)) return 'waiting';
  return phase || 'reading';
}
const retryActor = computed(() => actors.value.find((actor) => actor.phase === 'retrying')?.id);
const symbols = ref('');
watch(
  [retryActor, () => props.restart],
  ([actor]) => {
    symbols.value = actor ? retrySymbols() : '';
  },
  { immediate: true },
);
function bubbleWidth(name: string, caption: string) {
  const width = (text: string) =>
    Array.from(text).reduce(
      (size, char) => size + ((char.codePointAt(0) ?? 0) > 0xff ? 1 : 0.58),
      0,
    );
  return `${Math.max(width(name), width(caption) * 0.94) + 0.7}em`;
}
</script>

<template>
  <span class="bp-troupe" aria-hidden="true" :data-step="demo ? frame : undefined">
    <span
      v-for="actor in actors"
      :key="actor.id"
      class="bp-agent"
      :class="{ secondary: actor.place !== 0 }"
      :data-phase="actor.phase"
      :data-place="actor.place"
      :style="{ '--mark': actor.color, '--width': bubbleWidth(actor.label, actor.caption) }"
    >
      <span class="bp-point">
        <svg class="bp-tip" viewBox="0 0 28 28">
          <path
            stroke="#fff"
            stroke-linejoin="round"
            stroke-width="1.8"
            fill="currentColor"
            d="M2.4 3.5C2.1 2.2 3.1 1.6 4 2.2L25 14.1c.9.6.8 1.9-.4 2.1l-9.6 1.2c-.8.2-1.1.5-1.5 1.1L9 25.6c-.5.9-1.7.7-2-.5Z"
          />
          <path
            stroke="#ffffff"
            stroke-linecap="round"
            stroke-width="1.1"
            opacity=".37"
            d="m5.2 5.3 12 6.8"
          />
        </svg>
        <Transition name="pose"
          ><span
            v-if="actor.phase !== 'reading' && actor.phase !== 'acting'"
            :key="actor.phase === 'retrying' ? actor.phase + symbols : actor.phase"
            class="bp-pose"
            :class="'bp-pose-' + actor.phase"
          >
            <template v-if="actor.phase === 'thinking'"><i /><i /><i /></template>
            <template v-else-if="actor.phase === 'question'">?</template>
            <template v-else-if="actor.phase === 'retrying'"
              ><i v-for="(glyph, index) in symbols" :key="index" :style="{ '--i': index }">{{
                glyph
              }}</i></template
            >
            <template v-else-if="actor.phase === 'error'">!</template>
            <i-lucide-pause v-else-if="actor.phase === 'waiting'" />
            <i-lucide-check v-else-if="actor.phase === 'done'" /> </span
        ></Transition>
      </span>
      <span class="bp-name"
        ><strong>{{ actor.label }}</strong
        ><span class="bp-actionline"
          ><span :key="actor.caption">{{ actor.caption }}</span></span
        ></span
      >
    </span>
  </span>
</template>

<style scoped>
.bp-troupe,
.bp-agent {
  position: absolute;
  inset: 0;
  display: block;
  pointer-events: none;
}
.bp-troupe {
  transform: rotate(calc(-1 * var(--angle)));
  transition: transform 500ms var(--arc);
}
.bp-agent {
  --arrow: clamp(20px, 9.6cqi, 32px);
  --x: 33%;
  --y: 85%;
  z-index: 3;
  translate: var(--x) 0;
  transform: translateY(var(--y));
  color: var(--mark);
  transition:
    translate 760ms cubic-bezier(0.31, 0.02, 0.16, 1),
    transform 740ms cubic-bezier(0.43, 0, 0.13, 1.07);
}
.bp-agent[data-place='1'] {
  --x: 4%;
  --y: 38%;
  z-index: 1;
}
.bp-agent[data-place='2'] {
  --x: 69%;
  --y: 48%;
  z-index: 2;
}
.bp-troupe[data-step] .bp-agent[data-place='1'] {
  --x: -10%;
  --y: 35%;
}
.bp-troupe[data-step] .bp-agent[data-place='2'] {
  --x: 77%;
  --y: 54%;
}
.bp-troupe[data-step='1'] .bp-agent:not(.secondary) {
  --x: 36%;
  --y: 55%;
}
.bp-troupe[data-step='1'] .bp-agent[data-place='2'] {
  --x: 85%;
  --y: 68%;
}
.bp-troupe[data-step='3'] .bp-agent:not(.secondary) {
  --x: 41%;
  --y: 76%;
}
.bp-troupe[data-step='5'] .bp-agent:not(.secondary) {
  --x: 46%;
  --y: 77%;
}
.bp-troupe:is([data-step='2'], [data-step='4']) .bp-agent[data-place='2'] {
  --y: 31%;
  --x: 75%;
}
.bp-troupe:is([data-step='3'], [data-step='5']) .bp-agent[data-place='1'] {
  --x: -9%;
  --y: 52%;
}
.bp-troupe[data-step='6'] .bp-agent[data-place='1'] {
  --y: 60%;
}
.bp-troupe[data-step='6'] .bp-agent:not(.secondary) {
  --y: 94%;
}
@container mini (min-width: 280px) {
  .bp-troupe[data-step] .bp-agent[data-place='1'] .bp-name {
    transform: translate(-25px, -4px) scale(0.9);
  }
}
.bp-troupe[data-step='6'] .bp-agent[data-place='2'] {
  --x: 83%;
  --y: 31%;
}
.bp-point {
  position: absolute;
  top: 0;
  left: 0;
  display: grid;
  width: var(--arrow);
  height: var(--arrow);
  isolation: isolate;
  transform-origin: 6% 8%;
  transition: scale 0.45s var(--spring);
  perspective: 80px;
}
.bp-point::before {
  content: '';
  position: absolute;
  inset: -75%;
  border-radius: 50%;
  background: radial-gradient(
    circle,
    color-mix(in srgb, currentColor 43%, transparent),
    transparent 71%
  );
  z-index: -1;
  opacity: 0.76;
  transition:
    opacity 0.28s,
    scale 0.36s var(--arc);
}
.bp-tip {
  width: 100%;
  height: 100%;
  filter: drop-shadow(0 2px 3px color-mix(in srgb, currentColor 46%, transparent));
  transform-origin: 9% 9%;
}
.secondary .bp-point {
  scale: 0.76;
}
.secondary .bp-point::before {
  opacity: 0.46;
  scale: 0.8;
}
.bp-agent[data-phase='acting'] .bp-tip {
  animation: press 490ms 650ms var(--arc) both;
}
.bp-name {
  position: absolute;
  display: flex;
  align-items: flex-start;
  flex-direction: column;
  top: calc(var(--arrow) * 0.68);
  left: calc(var(--arrow) * 0.76);
  font-size: clamp(11px, 4.12cqi, 13px);
  line-height: 1.35;
  white-space: nowrap;
  letter-spacing: -0.02em;
  text-align: left;
  color: var(--ink);
  background: var(--surface-raised);
  border: 1px solid color-mix(in srgb, var(--mark) 63%, var(--line));
  border-radius: 4px 13px 13px 13px;
  box-shadow:
    0 2px 4px #203d600d,
    0 8px 15px -4px #0b244618;
  padding: 6px 11px;
  inline-size: calc(var(--width) + 22px);
  max-width: min(78cqi, 174px);
  transform-origin: 0 0;
  transition:
    inline-size 0.43s var(--arc),
    padding 0.42s var(--arc),
    border-color 0.34s,
    transform 0.46s var(--arc);
}
.bp-name strong,
.bp-actionline,
.bp-actionline span {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  display: block;
}
.bp-name strong {
  font-weight: 640;
}
.secondary .bp-name {
  inline-size: calc(var(--width) + 16px);
  padding: 4px 8px;
  transform: translate(-4px, -4px) scale(0.92);
  border-color: color-mix(in srgb, var(--mark) 42%, var(--line));
}
.bp-actionline {
  color: var(--ink-secondary);
  font-size: clamp(10.5px, 3.76cqi, 12px);
  font-weight: 460;
  max-height: 19px;
  transition:
    max-height 0.4s var(--arc),
    opacity 0.23s;
}
.bp-actionline span {
  padding-top: 2px;
  animation: agent-line 0.37s var(--arc) both;
}
.secondary .bp-actionline {
  opacity: 0;
  max-height: 0;
}
.bp-pose {
  position: absolute;
  left: 48%;
  top: -52%;
  display: flex;
  align-items: center;
  gap: 3px;
  white-space: nowrap;
  transform-origin: 0 100%;
  font:
    760 clamp(14px, 6.3cqi, 20px)/1 'Segoe UI',
    Arial,
    sans-serif;
  text-shadow: 0 0 2px var(--surface-raised);
}
.bp-pose-thinking {
  top: -27%;
}
.bp-pose-thinking i {
  width: clamp(3px, 1.4cqi, 4px);
  aspect-ratio: 1;
  border-radius: 50%;
  background: currentColor;
  animation: dots 1.32s ease-in-out infinite;
}
.bp-pose-thinking i:nth-child(2) {
  animation-delay: 0.13s;
}
.bp-pose-thinking i:nth-child(3) {
  animation-delay: 0.26s;
}
.bp-pose-question {
  top: -60%;
  left: 40%;
  animation: ask 0.58s var(--ease-out) both;
}
.bp-pose-retrying {
  gap: 0;
  font-size: clamp(13px, 5.3cqi, 18px);
  top: -61%;
  left: 36%;
  rotate: -8deg;
}
.bp-pose-retrying i {
  display: block;
  font-style: normal;
  animation: fizz 1.5s var(--ease-out) both;
  animation-delay: calc(var(--i) * 58ms + 0.28s);
}
.bp-pose-error {
  top: -70%;
  left: 28%;
  color: #f04d44;
  transform-origin: 3% 139%;
  animation: alert 0.61s var(--ease-out) both;
}
.bp-pose-waiting {
  color: var(--warning-text);
}
.bp-pose-done {
  color: var(--success-text);
  animation: ask 0.54s var(--ease-out) both;
}
.bp-pose svg {
  width: 1em;
  height: 1em;
  stroke-width: 3;
}
.pose-leave-active {
  transition: opacity 0.17s ease-out;
}
.pose-leave-to {
  opacity: 0;
}
@keyframes dots {
  0%,
  50%,
  100% {
    transform: translateY(0) scale(0.91);
    opacity: 0.82;
  }
  22% {
    transform: translateY(-4px) scale(1.08);
    opacity: 1;
  }
}
@container mini (max-width: 280px) {
  .bp-troupe[data-step] .secondary .bp-name {
    opacity: 0;
    visibility: hidden;
  }
  .bp-troupe[data-step] .bp-agent[data-place='2'] {
    --x: 85% !important;
  }
  .bp-troupe[data-step] .bp-agent[data-place='1'] {
    --x: -4% !important;
  }
}
@keyframes press {
  0%,
  100% {
    transform: none;
  }
  32% {
    transform: rotateX(18deg) rotateY(-11deg) scale(0.82, 0.78);
  }
  70% {
    transform: rotateX(-5deg) scale(1.05);
  }
}
@keyframes ask {
  0% {
    opacity: 0;
    transform: translate(-20%, 50%) scale(0.3) rotate(-38deg);
  }
  50% {
    transform: translate(0, -17%) scale(1.14) rotate(15deg);
  }
  80% {
    transform: rotate(-4deg);
  }
  100% {
    opacity: 1;
    transform: none;
  }
}
@keyframes alert {
  0% {
    opacity: 0;
    transform: rotate(90deg) scale(0.4);
  }
  45% {
    opacity: 1;
    transform: rotate(-13deg) scale(1.1);
  }
  74% {
    transform: rotate(5deg);
  }
  100% {
    transform: none;
  }
}
@keyframes fizz {
  0% {
    opacity: 0;
    transform: translate(-4px, 10px) scale(0.24) rotate(-26deg);
  }
  19% {
    opacity: 1;
    transform: translateY(-4px) scale(1.17) rotate(8deg);
  }
  35%,
  72% {
    opacity: 1;
    transform: translateY(calc((var(--i) - 1) * -1px)) scale(1.02) rotate(7deg);
  }
  100% {
    opacity: 0;
    transform: translateY(-7px) scale(0.86) rotate(-7deg);
  }
}
@keyframes agent-line {
  from {
    opacity: 0;
    transform: translateY(3px);
    filter: blur(2px);
  }
}
@container mini (max-width:249px) {
  .bp-agent[data-place='2'] {
    --x: 58% !important;
  }
  .bp-agent[data-place='1'] {
    --x: 0% !important;
  }
  .bp-agent {
    --x: 29%;
  }
  .secondary .bp-name {
    padding: 3px 6px;
    transform: translate(-5px, -5px) scale(0.85);
  }
}
@container mini (max-width:160px) {
  .bp-agent:not(.secondary) {
    --x: 14%;
  }
  .secondary .bp-name {
    display: none;
  }
  .bp-name {
    padding: 4px 7px;
  }
  .bp-agent {
    --arrow: 18px;
  }
}
</style>
