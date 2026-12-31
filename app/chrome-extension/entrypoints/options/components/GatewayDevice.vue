<script setup lang="ts">
import { useId } from 'vue';

defineProps<{ isLive: boolean; isBusy: boolean }>();
const rigId = useId();
</script>

<template>
  <span class="bp-art-box" aria-hidden="true">
    <span class="bp-rig" :class="{ 'is-alive': isLive, 'is-busy': isBusy }">
      <span class="bp-radiate"></span>
      <span class="bp-radiate"></span>
      <svg viewBox="0 0 112 84" fill="none">
        <defs>
          <linearGradient :id="`${rigId}-top`" x1=".5" x2=".75" y1="0" y2="1">
            <stop offset="0" stop-color="var(--metal-hi)" />
            <stop offset=".54" stop-color="var(--metal-m)" />
            <stop offset="1" stop-color="var(--metal)" />
          </linearGradient>
          <linearGradient :id="`${rigId}-side`" x1="0" x2="1">
            <stop offset="0" stop-color="var(--metal-edge)" />
            <stop offset=".03" stop-color="var(--metal)" />
            <stop offset=".55" stop-color="var(--metal-m)" />
            <stop offset=".62" stop-color="var(--metal-d)" />
            <stop offset=".75" stop-color="var(--metal-side)" />
            <stop offset="1" stop-color="var(--metal-d)" />
          </linearGradient>
          <linearGradient :id="`${rigId}-panel`" x1="0" x2="1">
            <stop offset="0" stop-color="var(--metal-hi)" />
            <stop offset=".35" stop-color="var(--metal)" />
            <stop offset="1" stop-color="var(--metal-d)" />
          </linearGradient>
        </defs>
        <g transform="translate(0 22)">
          <path
            d="M9 27c0-1.5 1.3-2.6 4.2-4.2l24-13.6c3.1-1.8 6.1-2.6 11.7-2L97 14.4c4.2.7 6.2 2 6.2 5v11.1c0 3.6-1.4 5.7-4.6 7.6l-23.9 14c-3.2 1.9-5.2 2.6-9.7 1.8l-49.4-7.6Q9 45.3 9 38Z"
            :fill="`url(#${rigId}-side)`"
            stroke="var(--metal-edge)"
            stroke-width=".85"
          />
          <path
            d="M9 27c0-2.1 1.7-3.6 4.8-3.6l51.4 7.9c7.6 1 8.9 4.1 8.9 8.4v9.7c0 3.8-2.1 5.5-7.1 4.8l-50.5-7.7Q9 45.2 9 38.2Z"
            :fill="`url(#${rigId}-panel)`"
            opacity=".55"
          />
          <path
            d="M13.2 23.8 36.9 9.6c3.4-2.1 6.6-2.8 11.8-2.2L97 14.5c5.7.7 8.4 4.4 3 7.4L76.4 36c-3.3 2-6.8 2.1-11.3 1.6l-50.7-7.8c-4.2-.8-5.8-3.3-1.2-6Z"
            :fill="`url(#${rigId}-top)`"
            stroke="var(--metal-hi)"
            stroke-width="1.5"
          />
          <path
            d="M11 41Q11.8 44 16 44.8L65 52.3Q70 53.4 72 52"
            fill="none"
            stroke="var(--metal-hi)"
            stroke-opacity=".62"
            stroke-width="1.3"
          />
          <path
            d="M81 37.9v6m4-8.5v6m4-8.5v6m4-8.5v6m4-8.5v6"
            stroke="var(--metal-side)"
            stroke-width="1.7"
            stroke-linecap="round"
          />
          <g transform="matrix(1 .153 0 1 15 32.5)">
            <rect width="49" height="8" rx="4" fill="var(--metal-hi)" />
            <rect y="-.75" width="49" height="7.9" rx="3.9" fill="var(--metal-edge)" />
            <rect x=".5" width="48" height="6.9" rx="3.45" class="bp-bay" />
            <circle
              class="bp-led-shine"
              cx="6"
              cy="3.35"
              r="4.8"
              fill="var(--lamp)"
              fill-opacity=".45"
            />
            <circle class="bp-led" cx="6" cy="3.4" r="2.05" />
            <rect x="12.5" y="2.5" width="10" height="1.8" rx=".85" class="bp-led" />
            <path
              d="M34 2.35v2.2m3.5-2.2v2.2m3.5-2.2v2.2m3.5-2.2v2.2"
              stroke="var(--metal-d)"
              stroke-width="1.3"
              stroke-linecap="round"
            />
          </g>
        </g>
        <g class="bp-device-top">
          <path
            d="M9 27c0-1.5 1.3-2.6 4.2-4.2l24-13.6c3.1-1.8 6.1-2.6 11.7-2L97 14.4c4.2.7 6.2 2 6.2 5v11.1c0 3.6-1.4 5.7-4.6 7.6l-23.9 14c-3.2 1.9-5.2 2.6-9.7 1.8l-49.4-7.6Q9 45.3 9 38Z"
            :fill="`url(#${rigId}-side)`"
            stroke="var(--metal-edge)"
            stroke-width=".85"
          />
          <path
            d="M9 27c0-2.1 1.7-3.6 4.8-3.6l51.4 7.9c7.6 1 8.9 4.1 8.9 8.4v9.7c0 3.8-2.1 5.5-7.1 4.8l-50.5-7.7Q9 45.2 9 38.2Z"
            :fill="`url(#${rigId}-panel)`"
            opacity=".55"
          />
          <path
            d="M13.2 23.8 36.9 9.6c3.4-2.1 6.6-2.8 11.8-2.2L97 14.5c5.7.7 8.4 4.4 3 7.4L76.4 36c-3.3 2-6.8 2.1-11.3 1.6l-50.7-7.8c-4.2-.8-5.8-3.3-1.2-6Z"
            :fill="`url(#${rigId}-top)`"
            stroke="var(--metal-hi)"
            stroke-width="1.5"
          />
          <path
            d="M11 41Q11.8 44 16 44.8L65 52.3Q70 53.4 72 52"
            fill="none"
            stroke="var(--metal-hi)"
            stroke-opacity=".62"
            stroke-width="1.3"
          />
          <path
            d="M81 37.9v6m4-8.5v6m4-8.5v6m4-8.5v6m4-8.5v6"
            stroke="var(--metal-side)"
            stroke-width="1.7"
            stroke-linecap="round"
          />
          <g transform="matrix(1 .153 0 1 15 32.5)">
            <rect width="49" height="8" rx="4" fill="var(--metal-hi)" />
            <rect y="-.75" width="49" height="7.9" rx="3.9" fill="var(--metal-edge)" />
            <rect x=".5" width="48" height="6.9" rx="3.45" class="bp-bay" />
            <circle
              class="bp-led-shine"
              cx="6"
              cy="3.35"
              r="4.8"
              fill="var(--lamp)"
              fill-opacity=".45"
            />
            <circle class="bp-led" cx="6" cy="3.4" r="2.05" />
            <rect x="12.5" y="2.5" width="10" height="1.8" rx=".85" class="bp-led" />
            <path
              d="M34 2.35v2.2m3.5-2.2v2.2m3.5-2.2v2.2m3.5-2.2v2.2"
              stroke="var(--metal-d)"
              stroke-width="1.3"
              stroke-linecap="round"
            />
          </g>
          <g transform="matrix(1 .15 -.87 .52 53.2 13.2)">
            <rect
              width="18.7"
              height="15.5"
              rx="3.65"
              fill="none"
              stroke="var(--metal-d)"
              stroke-width="1.75"
            />
            <path
              d="M4 4.3h5M4 7.4h3M10.2 8.1l5.4 13.3 2-5.2 5.6-1.9Z"
              stroke="var(--metal-hi)"
              stroke-linecap="round"
              stroke-linejoin="round"
              stroke-width="1.2"
              fill="var(--metal-edge)"
            />
          </g>
        </g>
      </svg>
    </span>
  </span>
</template>

<style scoped>
.bp-art-box {
  --lamp: #0bb780;
  --metal-hi: #fcfeff;
  --metal: #e0e8ef;
  --metal-d: #b9c5d0;
  --metal-edge: #c2cdda;
  --metal-side: #aab8c7;
  --metal-m: #e2e9f1;
}
:global(:root[data-theme='dark']) .bp-art-box {
  --lamp: #46e5ae;
  --metal-hi: #6b7991;
  --metal: #47566e;
  --metal-d: #34425b;
  --metal-edge: #66758d;
  --metal-side: #29334b;
  --metal-m: #4b5872;
}
.bp-art-box {
  position: relative;
  display: grid;
  place-items: center;
  grid-column: 1;
  grid-row: 1 / -1;
  width: 100%;
  height: 100%;
  pointer-events: none;
}

.bp-rig {
  isolation: isolate;
  position: relative;
  display: grid;
  place-items: center;
  width: 100%;
  height: 100%;
}

.bp-rig > svg {
  width: 96%;
  max-width: 98px;
  height: auto;
  overflow: visible;
  filter: drop-shadow(0 6px 5px rgba(25, 36, 84, 0.14));
}

.bp-bay {
  fill: #444e62;
}

:global(:root[data-theme='dark']) .bp-bay {
  fill: #151d32;
}

.bp-device-top {
  transform-origin: center;
  transition: transform 460ms cubic-bezier(0.18, 1.21, 0.29, 1);
}

.bp-led {
  fill: var(--lamp);
}

.bp-rig:not(.is-alive) {
  --lamp: var(--metal-side);
  filter: saturate(0.28);
}

.bp-rig:not(.is-alive) .bp-led-shine {
  opacity: 0;
}

.bp-rig.is-alive .bp-led-shine {
  animation: bp-led 4.1s ease-in-out infinite;
}

.bp-radiate {
  position: absolute;
  left: 50%;
  top: 58%;
  transform: translate(-50%, -50%) rotate(-7deg) scale(0.65);
  width: 85%;
  height: 75%;
  border-radius: 50%;
  border: 1px solid color-mix(in srgb, var(--success-fill) 32%, transparent);
  opacity: 0;
  z-index: -1;
  pointer-events: none;
}

.bp-rig.is-busy .bp-radiate {
  animation: bp-airwave 3.4s var(--ease-out) infinite;
}

.bp-rig.is-busy .bp-radiate:nth-child(2) {
  animation-delay: 0.48s;
}
@keyframes bp-led {
  0%,
  100% {
    opacity: 0.35;
  }
  53% {
    opacity: 0.92;
  }
}

@keyframes bp-airwave {
  0% {
    transform: translate(-50%, -50%) rotate(-7deg) scale(0.65);
    opacity: 0;
  }
  16% {
    opacity: 0.87;
  }
  74%,
  100% {
    transform: translate(-50%, -50%) rotate(-7deg) scale(1.38);
    opacity: 0;
  }
}
@media (prefers-reduced-motion: reduce) {
  .bp-device-top,
  .bp-led-shine,
  .bp-radiate {
    animation: none !important;
    transition: none !important;
  }
}
</style>
