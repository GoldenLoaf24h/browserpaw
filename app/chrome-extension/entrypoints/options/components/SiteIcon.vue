<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { PluginSite } from '../plugin-sites';
import { getCachedSiteIcon, resolveSiteIcon } from '../site-icon-resolver';
import CategoryGlyph from './CategoryGlyph.vue';

const props = defineProps<{ site: PluginSite }>();
const failed = ref(new Set<string>());
const remoteDataUrl = ref<string | undefined>(undefined);

watch(
  [() => props.site.icon, () => props.site.domain],
  async ([icon, domain], _prev, onCleanup) => {
    failed.value.clear();
    if (icon || !domain) {
      remoteDataUrl.value = undefined;
      return;
    }
    let cancelled = false;
    onCleanup(() => {
      cancelled = true;
    });
    const cached = getCachedSiteIcon(domain);
    remoteDataUrl.value = cached;
    if (cached) return;
    const fetched = await resolveSiteIcon(domain);
    if (!cancelled && fetched) remoteDataUrl.value = fetched;
  },
  { immediate: true },
);

const src = computed(() => {
  if (props.site.icon) return `/images/sites/${props.site.icon}.png`;
  if (remoteDataUrl.value && !failed.value.has(remoteDataUrl.value)) return remoteDataUrl.value;
  if (!props.site.domain || !chrome.runtime.id) return '';
  const favicon = new URL(chrome.runtime.getURL('_favicon/'));
  favicon.searchParams.set('pageUrl', `https://${props.site.domain}/`);
  favicon.searchParams.set('size', '64');
  return favicon.href;
});

const monogram = computed(() => {
  const label = (props.site.name || props.site.domain || '').trim();
  if (!label) return '';
  return label.slice(0, 2).toUpperCase();
});
</script>

<template>
  <span class="site-icon" aria-hidden="true">
    <img
      v-if="src && !failed.has(src)"
      :key="src"
      :src="src"
      alt=""
      :class="{ favicon: !site.icon, 'is-remote': !site.icon }"
      @error="failed.add(src)"
    />
    <span v-else-if="site.domain && monogram" class="site-monogram">{{ monogram }}</span>
    <CategoryGlyph v-else :category="site.plugins[0].category" />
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
