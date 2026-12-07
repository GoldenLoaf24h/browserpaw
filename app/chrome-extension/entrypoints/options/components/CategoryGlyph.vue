<script setup lang="ts">
import type { MarketplaceCategory } from 'chrome-mcp-shared';

defineProps<{ category: MarketplaceCategory | 'all' }>();
</script>

<template>
  <span class="category-glyph" :data-category="category" aria-hidden="true">
    <i-lucide-message-circle v-if="category === 'social'" />
    <i-lucide-code v-else-if="category === 'code'" />
    <i-lucide-play v-else-if="category === 'video'" />
    <i-lucide-users v-else-if="category === 'community'" />
    <i-lucide-book-open v-else-if="category === 'research'" />
    <i-lucide-layout-grid v-else-if="category === 'all'" />
    <i-lucide-box v-else />
  </span>
</template>
