<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch } from 'vue';

const props = defineProps<{ paused: boolean }>();
const canvas = ref<HTMLCanvasElement>();
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const inkLevels = 24;
const pointer = { x: 0, y: 0, strength: 0 };
const pointerTarget = { x: 0, y: 0, strength: 0 };
let context: CanvasRenderingContext2D | null = null;
let width = 0;
let height = 0;
let amplitude = 0;
let frame = 0;
let elapsed = 0;
let lastTime: number | undefined;
let grid: { x: number; y: number; u: number; v: number; depth: number }[] = [];

function paint() {
  if (!context) return;
  const ink = context;
  const time = elapsed * 0.00051;
  ink.clearRect(0, 0, width, height);
  const layers = Array.from({ length: inkLevels }, () => new Path2D());
  for (const { x, y, u, v, depth } of grid) {
    const swell = v * 9.8 - u * 6.4 - time + 1.27 * Math.sin(u * 4.4 + v * 2.2);
    const breaker = v * 16.6 + u * 10.5 - time * 1.19;
    const surface =
      0.73 * Math.sin(swell) + 0.23 * Math.sin(breaker) + 0.06 * Math.cos(u * 26 - time);
    const crest = (0.5 + 0.5 * Math.sin(swell + 0.76 + 0.31 * Math.sin(breaker))) ** 2.3;
    const dotX = x + depth * (13 * Math.cos(swell) + 5 * Math.cos(breaker));
    let dotY = y - surface * amplitude * depth;

    if (pointer.strength > 0.01) {
      const dx = dotX - pointer.x;
      const dy = dotY - pointer.y;
      const distance = dx * dx + dy * dy;
      const ripple = 1 - distance / (148 * 148);
      if (ripple > 0) {
        dotY -=
          ripple ** 2 * pointer.strength * 15 * Math.cos(Math.sqrt(distance) * 0.032 - time * 2.8);
      }
    }

    const radius = 0.62 + depth * (0.65 + crest * 3.45);
    const opacity = 0.12 + 0.88 * crest * (0.52 + Math.min(depth, 1) * 0.48);
    const layer = layers[Math.round(opacity * (inkLevels - 1))];
    layer.moveTo(dotX + radius, dotY);
    layer.arc(dotX, dotY, radius, 0, Math.PI * 2);
  }
  ink.fillStyle = '#141416';
  layers.forEach((layer, index) => {
    ink.globalAlpha = index / (inkLevels - 1);
    ink.fill(layer);
  });
  ink.globalAlpha = 1;
}

function canAnimate() {
  return !props.paused && !reducedMotion.matches && !document.hidden;
}

function tick(now: number) {
  const delta = lastTime === undefined ? 0 : Math.min(now - lastTime, 50);
  elapsed += delta;
  lastTime = now;
  const approach = 1 - Math.exp(-delta * 0.011);
  pointer.x += (pointerTarget.x - pointer.x) * approach;
  pointer.y += (pointerTarget.y - pointer.y) * approach;
  pointer.strength += (pointerTarget.strength - pointer.strength) * approach;
  paint();
  frame = requestAnimationFrame(tick);
}

function syncMotion() {
  cancelAnimationFrame(frame);
  lastTime = undefined;
  if (canAnimate()) frame = requestAnimationFrame(tick);
  else paint();
}

function resize() {
  if (!canvas.value || !context) return;
  width = canvas.value.clientWidth;
  height = canvas.value.clientHeight;
  if (!width || !height) return;
  const ratio = Math.min(window.devicePixelRatio || 1, 2);
  canvas.value.width = Math.round(width * ratio);
  canvas.value.height = Math.round(height * ratio);
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  amplitude = Math.min(64, height * 0.094);
  const spacing = Math.max(16, Math.sqrt((width * height) / 2050));
  grid = [];
  // Pack the rows toward the far edge so the moving surface reads as depth.
  for (let y = -amplitude, row = 0; y <= height + amplitude; row += 1) {
    const v = y / height;
    const depth = 0.48 + 0.62 * Math.min(1, Math.max(0, v));
    for (let x = -spacing; x <= width + spacing; x += spacing) {
      const staggeredX = x + ((row % 2) * spacing) / 2;
      grid.push({ x: staggeredX, y, u: staggeredX / width, v, depth });
    }
    y += spacing * (0.64 + 0.36 * depth);
  }
  paint();
}

function trackPointer(event: PointerEvent) {
  if (event.pointerType !== 'mouse') return;
  pointerTarget.x = event.clientX;
  pointerTarget.y = event.clientY;
  pointerTarget.strength =
    event.target instanceof Element && event.target.closest('.welcome-sheet') ? 0 : 1;
}

function releasePointer(event: PointerEvent) {
  if (!event.relatedTarget) pointerTarget.strength = 0;
}

watch(() => props.paused, syncMotion);
onMounted(() => {
  context = canvas.value?.getContext('2d') ?? null;
  if (!context) return;
  resize();
  syncMotion();
  window.addEventListener('resize', resize);
  window.addEventListener('pointermove', trackPointer, { passive: true });
  window.addEventListener('pointerout', releasePointer);
  document.addEventListener('visibilitychange', syncMotion);
  reducedMotion.addEventListener('change', syncMotion);
});
onUnmounted(() => {
  cancelAnimationFrame(frame);
  window.removeEventListener('resize', resize);
  window.removeEventListener('pointermove', trackPointer);
  window.removeEventListener('pointerout', releasePointer);
  document.removeEventListener('visibilitychange', syncMotion);
  reducedMotion.removeEventListener('change', syncMotion);
});
</script>

<template>
  <canvas ref="canvas" class="welcome-field" aria-hidden="true"></canvas>
</template>
