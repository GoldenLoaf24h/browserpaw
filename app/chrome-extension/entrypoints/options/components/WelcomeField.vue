<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';

const props = defineProps<{ paused: boolean }>();
const field = ref<HTMLElement>();
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

function trackPointer(event: PointerEvent) {
  if (props.paused || reducedMotion.matches || event.pointerType !== 'mouse') return;
  field.value?.style.setProperty('--field-x', `${event.clientX}px`);
  field.value?.style.setProperty('--field-y', `${event.clientY}px`);
}

onMounted(() => window.addEventListener('pointermove', trackPointer, { passive: true }));
onUnmounted(() => window.removeEventListener('pointermove', trackPointer));
</script>

<template>
  <div ref="field" class="welcome-field" :data-paused="paused" aria-hidden="true"></div>
</template>
