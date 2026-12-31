<script setup lang="ts">
import { computed, ref, watch } from 'vue';

const props = withDefaults(
  defineProps<{
    value: number | string;
    locale?: string;
    suffix?: string;
    prefix?: string;
    maximumFractionDigits?: number;
    ariaLabel?: string;
  }>(),
  { locale: undefined, suffix: '', prefix: '', ariaLabel: undefined },
);

const direction = ref<'up' | 'down' | 'same'>('same');

const formatted = computed(() => {
  if (typeof props.value !== 'number') return String(props.value);
  return new Intl.NumberFormat(props.locale, {
    maximumFractionDigits: props.maximumFractionDigits,
  }).format(props.value);
});
const fullText = computed(() => `${props.prefix}${formatted.value}${props.suffix}`);
const reservedWidth = computed(() => `${Math.max(1, fullText.value.length)}ch`);

watch(
  () => props.value,
  (next, previous) => {
    if (typeof next !== 'number' || typeof previous !== 'number' || next === previous) {
      direction.value = 'same';
      return;
    }
    direction.value = next > previous ? 'up' : 'down';
  },
);
</script>

<template>
  <span
    class="animated-number"
    :class="`animated-number-${direction}`"
    :style="{ minWidth: reservedWidth }"
    :aria-label="ariaLabel"
    aria-live="polite"
  >
    <Transition name="number-blur">
      <span :key="fullText" class="animated-number-value">
        {{ fullText }}
      </span>
    </Transition>
  </span>
</template>

<style scoped>
.animated-number {
  display: inline-grid;
  align-items: baseline;
  justify-items: start;
  overflow: hidden;
  vertical-align: baseline;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.animated-number-value {
  grid-area: 1 / 1;
  display: block;
  min-width: 1ch;
  will-change: transform, opacity, filter;
}

.number-blur-enter-active,
.number-blur-leave-active {
  transition:
    opacity var(--duration-fast) var(--ease-smooth-out),
    transform var(--duration-fast) var(--ease-smooth-out),
    filter var(--duration-fast) var(--ease-smooth-out);
}

.number-blur-leave-active {
  pointer-events: none;
}

.number-blur-enter-from {
  opacity: 0;
  transform: translate3d(0, 0.36em, 0);
  filter: blur(var(--blur-small));
}

.number-blur-leave-to {
  opacity: 0;
  transform: translate3d(0, -0.36em, 0);
  filter: blur(var(--blur-small));
}

.animated-number-down .number-blur-enter-from {
  transform: translate3d(0, -0.36em, 0);
}

.animated-number-down .number-blur-leave-to {
  transform: translate3d(0, 0.36em, 0);
}

@media (prefers-reduced-motion: reduce) {
  .number-blur-enter-active,
  .number-blur-leave-active {
    transition: none;
  }
  .number-blur-enter-from,
  .number-blur-leave-to,
  .animated-number-down .number-blur-enter-from,
  .animated-number-down .number-blur-leave-to {
    transform: none;
    filter: none;
  }
}
</style>
