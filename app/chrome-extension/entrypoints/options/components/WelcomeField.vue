<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch } from 'vue';

const props = defineProps<{ paused: boolean }>();
const canvasRef = ref<HTMLCanvasElement>();
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const colorScheme = window.matchMedia('(prefers-color-scheme: dark)');

const SPACING = 24;
const BASE_RADIUS = 1.15;
const MAX_RADIUS = 2.45;
const POINTER_RADIUS = 190;

let rafId = 0;
let phase = 0;
let lastFrame = 0;
let width = 0;
let height = 0;
let dpr = 1;
let pointerX = -9999;
let pointerY = -9999;
let pointerStrength = 0;
let pointerActive = false;
let palette = {
  baseRgb: '148, 163, 184',
  accentRgb: '37, 99, 235',
  baseAlpha: 0.24,
  waveAlpha: 0.34,
};
let themeObserver: MutationObserver | undefined;

function parseCssColorToRgb(color: string, fallback: string): string {
  const match = color.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
  if (match) return `${match[1]}, ${match[2]}, ${match[3]}`;
  const hex = color.trim().match(/^#([0-9a-f]{6})$/i);
  if (hex) {
    const value = parseInt(hex[1], 16);
    return `${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255}`;
  }
  return fallback;
}

function refreshPalette() {
  const root = document.documentElement;
  const styles = getComputedStyle(root);
  const isDark = root.dataset.theme === 'dark' || (!root.dataset.theme && colorScheme.matches);
  const accentRaw = styles.getPropertyValue('--accent').trim();
  palette = {
    baseRgb: isDark ? '148, 163, 184' : '120, 134, 155',
    accentRgb: parseCssColorToRgb(accentRaw, isDark ? '96, 165, 250' : '37, 99, 235'),
    baseAlpha: isDark ? 0.2 : 0.22,
    waveAlpha: isDark ? 0.38 : 0.34,
  };
}

function resizeCanvas() {
  const canvas = canvasRef.value;
  if (!canvas) return;
  dpr = Math.min(window.devicePixelRatio || 1, 2);
  width = window.innerWidth;
  height = window.innerHeight;
  canvas.width = Math.max(1, Math.floor(width * dpr));
  canvas.height = Math.max(1, Math.floor(height * dpr));
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  drawFrame(phase);
}

function drawFrame(t: number) {
  const canvas = canvasRef.value;
  if (!canvas || width === 0 || height === 0) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);

  const cols = Math.ceil(width / SPACING) + 2;
  const rows = Math.ceil(height / SPACING) + 2;
  const offsetX = ((width - (cols - 1) * SPACING) * 0.5) % SPACING;
  const offsetY = ((height - (rows - 1) * SPACING) * 0.5) % SPACING;
  const cx = width * 0.5;
  const cy = height * 0.48;

  for (let row = 0; row < rows; row++) {
    const y = offsetY + row * SPACING;
    for (let col = 0; col < cols; col++) {
      const x = offsetX + col * SPACING;
      const dxCenter = x - cx;
      const dyCenter = y - cy;
      const distCenter = Math.hypot(dxCenter, dyCenter);

      // Dual gentle traveling waves + concentric slow breath
      const waveA = Math.sin(x * 0.0115 + y * 0.0075 - t * 0.72);
      const waveB = Math.cos(distCenter * 0.014 - t * 0.58);
      const combined = (waveA * 0.55 + waveB * 0.45 + 1) * 0.5; // 0..1

      let ripple = 0;
      if (pointerStrength > 0.005) {
        const dx = x - pointerX;
        const dy = y - pointerY;
        const dist = Math.hypot(dx, dy);
        if (dist < POINTER_RADIUS) {
          const falloff = 1 - dist / POINTER_RADIUS;
          const ring = Math.sin(dist * 0.055 - t * 2.4) * 0.5 + 0.5;
          ripple = falloff * falloff * (0.45 + ring * 0.55) * pointerStrength;
        }
      }

      const lift = Math.min(1, combined * 0.78 + ripple * 0.95);
      const radius = BASE_RADIUS + (MAX_RADIUS - BASE_RADIUS) * Math.pow(lift, 1.45);
      const accentMix = Math.max(0, (lift - 0.42) / 0.58);

      if (accentMix > 0.08) {
        const alpha = palette.baseAlpha * 0.7 + accentMix * palette.waveAlpha;
        ctx.fillStyle = `rgba(${palette.accentRgb}, ${alpha.toFixed(3)})`;
      } else {
        const alpha = palette.baseAlpha * (0.68 + lift * 0.55);
        ctx.fillStyle = `rgba(${palette.baseRgb}, ${alpha.toFixed(3)})`;
      }

      ctx.beginPath();
      ctx.arc(x, y, radius, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

function tick(now: number) {
  if (props.paused || reducedMotion.matches) {
    rafId = 0;
    return;
  }
  const dt = lastFrame ? Math.min(0.05, (now - lastFrame) / 1000) : 0.016;
  lastFrame = now;
  phase += dt;
  const targetStrength = pointerActive ? 1 : 0;
  pointerStrength += (targetStrength - pointerStrength) * Math.min(1, dt * 6);
  drawFrame(phase);
  rafId = requestAnimationFrame(tick);
}

function startLoop() {
  if (rafId || props.paused || reducedMotion.matches) return;
  lastFrame = 0;
  rafId = requestAnimationFrame(tick);
}

function stopLoop() {
  if (rafId) {
    cancelAnimationFrame(rafId);
    rafId = 0;
  }
}

function onPointerMove(event: PointerEvent) {
  if (props.paused || reducedMotion.matches || event.pointerType !== 'mouse') return;
  pointerX = event.clientX;
  pointerY = event.clientY;
  pointerActive = true;
}

function onPointerLeave() {
  pointerActive = false;
}

function onMotionChange() {
  if (reducedMotion.matches) {
    stopLoop();
    pointerStrength = 0;
    drawFrame(0.6);
  } else if (!props.paused) {
    startLoop();
  }
}

function onThemeChange() {
  refreshPalette();
  drawFrame(phase);
}

watch(
  () => props.paused,
  (paused) => {
    if (paused) {
      stopLoop();
      drawFrame(phase);
    } else if (!reducedMotion.matches) {
      startLoop();
    }
  },
);

onMounted(() => {
  refreshPalette();
  resizeCanvas();
  window.addEventListener('resize', resizeCanvas, { passive: true });
  window.addEventListener('pointermove', onPointerMove, { passive: true });
  window.addEventListener('pointerleave', onPointerLeave, { passive: true });
  reducedMotion.addEventListener('change', onMotionChange);
  colorScheme.addEventListener('change', onThemeChange);
  themeObserver = new MutationObserver(onThemeChange);
  themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme'],
  });
  if (reducedMotion.matches) {
    drawFrame(0.6);
  } else if (!props.paused) {
    startLoop();
  }
});

onUnmounted(() => {
  stopLoop();
  themeObserver?.disconnect();
  window.removeEventListener('resize', resizeCanvas);
  window.removeEventListener('pointermove', onPointerMove);
  window.removeEventListener('pointerleave', onPointerLeave);
  reducedMotion.removeEventListener('change', onMotionChange);
  colorScheme.removeEventListener('change', onThemeChange);
});
</script>

<template>
  <div class="welcome-field" :data-paused="paused" aria-hidden="true">
    <canvas ref="canvasRef" class="welcome-field-canvas"></canvas>
  </div>
</template>
