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
  display: grid;
  place-items: center;
  overflow: hidden;
  border-radius: 25%;
  background: var(--surface-sunken);
  box-shadow: inset 0 0 0 1px var(--line);
}
img {
  width: 100%;
  height: 100%;
  object-fit: contain;
}
.favicon {
  width: 68%;
  height: 68%;
}
</style>
