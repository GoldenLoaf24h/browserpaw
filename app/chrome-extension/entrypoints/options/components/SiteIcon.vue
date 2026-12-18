<script setup lang="ts">
import { computed, ref } from 'vue';
import type { PluginSite } from '../plugin-sites';
import CategoryGlyph from './CategoryGlyph.vue';

const props = defineProps<{ site: PluginSite }>();
const failed = ref(false);
const src = computed(() => {
  const { domain, icon } = props.site;
  if (icon) return `/images/sites/${icon}.png`;
  if (!domain) return '';
  const url = new URL(chrome.runtime.getURL('_favicon/'));
  url.searchParams.set('pageUrl', `https://${domain}/`);
  url.searchParams.set('size', '64');
  return url.href;
});
</script>

<template>
  <span class="site-icon" aria-hidden="true">
    <img
      v-if="src && !failed"
      :src="src"
      alt=""
      :class="{ favicon: !site.icon }"
      @error="failed = true"
    />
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
@supports (corner-shape: superellipse(1.3)) {
  .site-icon {
    corner-shape: superellipse(1.3);
  }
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
}
</style>
