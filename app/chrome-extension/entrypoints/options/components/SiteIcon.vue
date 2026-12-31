<script lang="ts">
export { resetDefaultFaviconSignatureForTests } from '../site-icon-state';
</script>

<script setup lang="ts">
import { useSiteIcon, type SiteIconInput } from '../site-icon-state';
import CategoryGlyph from './CategoryGlyph.vue';

const props = defineProps<{
  site: SiteIconInput;
}>();

const { inlineBrand, failed, src, monogram, onImageLoad, onImageError } = useSiteIcon(
  () => props.site,
);
</script>

<template>
  <span class="site-icon" aria-hidden="true">
    <svg v-if="inlineBrand === 'youtube'" class="site-brand-svg" viewBox="0 0 36 36" fill="none">
      <rect width="36" height="36" rx="9" fill="#FF0000" />
      <path
        d="M27.3 13.7a2.6 2.6 0 0 0-1.83-1.84C23.86 11.4 18 11.4 18 11.4s-5.86 0-7.47.46A2.6 2.6 0 0 0 8.7 13.7C8.25 15.32 8.25 18 8.25 18s0 2.68.45 4.3a2.6 2.6 0 0 0 1.83 1.84c1.61.46 7.47.46 7.47.46s5.86 0 7.47-.46a2.6 2.6 0 0 0 1.83-1.84c.45-1.62.45-4.3.45-4.3s0-2.68-.45-4.3Z"
        fill="#FFFFFF"
      />
      <path d="M16 20.85V15.15L21 18l-5 2.85Z" fill="#FF0000" />
    </svg>
    <svg
      v-else-if="inlineBrand === 'linkedin'"
      class="site-brand-svg"
      viewBox="0 0 36 36"
      fill="none"
    >
      <rect width="36" height="36" rx="9" fill="#0A66C2" />
      <circle cx="11.5" cy="11.5" r="2.1" fill="#FFFFFF" />
      <rect x="9.7" y="15.3" width="3.6" height="11.4" rx="0.8" fill="#FFFFFF" />
      <path
        d="M16.2 15.3h3.4v1.6h.05c.48-.9 1.66-1.86 3.42-1.86 3.66 0 4.33 2.38 4.33 5.48v6.18h-3.6v-5.48c0-1.31-.03-2.99-1.84-2.99-1.84 0-2.12 1.43-2.12 2.9v5.57h-3.64V15.3Z"
        fill="#FFFFFF"
      />
    </svg>
    <svg
      v-else-if="inlineBrand === 'google-maps'"
      class="site-brand-svg"
      viewBox="0 0 36 36"
      fill="none"
    >
      <rect width="36" height="36" rx="9" fill="#F8FAFC" />
      <path
        d="M18 7.5c-4.7 0-8.5 3.8-8.5 8.5 0 6.2 8.5 12.8 8.5 12.8s8.5-6.6 8.5-12.8c0-4.7-3.8-8.5-8.5-8.5Z"
        fill="#34A853"
      />
      <path
        d="M18 7.5c-4.7 0-8.5 3.8-8.5 8.5 0 2.3.9 4.5 2.4 6.5L22.5 9c-1.3-.95-2.8-1.5-4.5-1.5Z"
        fill="#EA4335"
      />
      <path d="M18 7.5v8.5l8.1-2.5C25 10 21.8 7.5 18 7.5Z" fill="#4285F4" />
      <path d="M11.9 22.5 18 28.8c1.5-1.2 3.3-2.9 4.9-4.9L18 16l-6.1 6.5Z" fill="#FBBC04" />
      <circle cx="18" cy="15.8" r="3.2" fill="#FFFFFF" />
    </svg>
    <svg
      v-else-if="inlineBrand === 'hacker-news'"
      class="site-brand-svg"
      viewBox="0 0 36 36"
      fill="none"
    >
      <rect width="36" height="36" rx="8" fill="#FF6600" />
      <path d="m11 9 7 11 7-11m-7 11v8" stroke="#FFF" stroke-width="3.2" />
    </svg>
    <svg v-else-if="inlineBrand === 'mdn'" class="site-brand-svg" viewBox="0 0 36 36" fill="none">
      <rect width="36" height="36" rx="8" fill="#16191E" />
      <path d="m6 26 4-15h1l1 13 7-13h1l-1 15m4-1h7" stroke="#FFF" stroke-width="2.5" />
      <path d="m24 20 3-11" stroke="#87C8FF" stroke-width="2.4" />
    </svg>
    <svg
      v-else-if="inlineBrand === 'douban'"
      class="site-brand-svg"
      viewBox="0 0 36 36"
      fill="none"
    >
      <rect width="36" height="36" rx="8" fill="#168F39" />
      <path d="M6 8h24M9 13h18v7H9zM12 22l2 5m10-5-2 5M6 28h24" stroke="#FFF" stroke-width="3.3" />
    </svg>
    <svg v-else-if="inlineBrand === 'v2ex'" class="site-brand-svg" viewBox="0 0 36 36" fill="none">
      <rect width="36" height="36" rx="8" fill="#353940" />
      <path d="M8 11h11l7 7-7 7H8l7-7z" fill="#FFF" />
    </svg>
    <svg v-else-if="inlineBrand === 'arxiv'" class="site-brand-svg" viewBox="0 0 36 36" fill="none">
      <rect width="36" height="36" rx="8" fill="#B31B1B" />
      <path
        d="M10 7c6 5 10 16 17 22M26 9l-9 8c-3 3-6 8-8 11"
        stroke="#FFF"
        stroke-width="2.9"
        stroke-linecap="round"
      />
      <path d="M12 13l11 11" stroke="#F8C3AA" stroke-width="2.4" stroke-linecap="round" />
    </svg>
    <img
      v-else-if="src && !failed.has(src)"
      :key="src"
      :src="src"
      alt=""
      :class="{ favicon: !site.icon, 'is-remote': !site.icon }"
      @load="onImageLoad"
      @error="onImageError"
    />
    <span v-else-if="site.domain && monogram" class="site-monogram">{{ monogram }}</span>
    <CategoryGlyph v-else-if="site.plugins?.length" :category="site.plugins[0].category" />
  </span>
</template>

<style scoped>
.site-icon {
  width: var(--site-icon-size, 40px);
  height: var(--site-icon-size, 40px);
  flex: none;
  display: grid;
  place-items: center;
  overflow: hidden;
  border-radius: 26%;
  background: var(--surface-sunken);
  box-shadow: inset 0 0 0 1px var(--line);
}
img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.site-brand-svg {
  width: 100%;
  height: 100%;
  display: block;
}
.favicon {
  width: 64%;
  height: 64%;
  object-fit: contain;
  border-radius: 18%;
}
.is-remote {
  animation: icon-fade-in 240ms var(--ease-smooth-out) both;
}
.site-monogram {
  font-size: 12px;
  font-weight: var(--weight-bold);
  letter-spacing: -0.02em;
  color: var(--ink-secondary);
}
@keyframes icon-fade-in {
  from {
    opacity: 0;
    transform: scale(0.92);
  }
  to {
    opacity: 1;
    transform: scale(1);
  }
}
@media (prefers-reduced-motion: reduce) {
  .is-remote {
    animation: none;
  }
}
</style>
