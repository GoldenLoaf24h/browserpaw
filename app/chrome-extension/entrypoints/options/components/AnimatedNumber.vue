<script setup lang="ts">
import { computed, ref, watch } from 'vue';

const props = withDefaults(
  defineProps<{
    value: number | string;
    locale?: string;
    suffix?: string;
    prefix?: string;
    ariaLabel?: string;
  }>(),
  { locale: undefined, suffix: '', prefix: '', ariaLabel: undefined },
);

const direction = ref<'up' | 'down' | 'same'>('same');

const formatted = computed(() => {
  if (typeof props.value !== 'number') return String(props.value);
  return new Intl.NumberFormat(props.locale).format(props.value);
});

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
    :aria-label="ariaLabel"
    aria-live="polite"
  >
    <Transition name="number-blur" mode="out-in">
      <span :key="`${value}`" class="animated-number-value">
        {{ prefix }}{{ formatted }}{{ suffix }}
      </span>
    </Transition>
  </span>
</template>

<style scoped>
.animated-number {
  display: inline-grid;
  min-width: 0;
  overflow: hidden;
  vertical-align: baseline;
  font-variant-numeric: tabular-nums;
}

.animated-number-value {
  display: block;
  min-width: 1ch;
  will-change: transform, opacity, filter;
}

.number-blur-enter-active,
.number-blur-leave-active {
  transition:
    opacity var(--duration-medium) var(--ease-smooth-out),
    transform var(--duration-medium) var(--ease-smooth-out),
    filter var(--duration-medium) var(--ease-smooth-out);
}

.number-blur-enter-from {
  opacity: 0;
  transform: translate3d(0, 0.42em, 0);
  filter: blur(var(--blur-medium));
}

.number-blur-leave-to {
  opacity: 0;
  transform: translate3d(0, -0.42em, 0);
  filter: blur(var(--blur-medium));
}

.animated-number-down .number-blur-enter-from {
  transform: translate3d(0, -0.42em, 0);
}

.animated-number-down .number-blur-leave-to {
  transform: translate3d(0, 0.42em, 0);
}

@media (prefers-reduced-motion: reduce) {
  .number-blur-enter-active,
  .number-blur-leave-active {
    transition: none;
  }
}
</style>
