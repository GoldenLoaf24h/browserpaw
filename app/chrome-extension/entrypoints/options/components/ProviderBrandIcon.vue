<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { CustomSearchApiIcon } from 'chrome-mcp-shared';
import { providerArtwork } from './provider-artwork';

const props = defineProps<{
  provider: string;
  icon?: CustomSearchApiIcon;
  size?: number;
  compact?: boolean;
}>();

const imageFailed = ref(false);
watch(
  () => [props.provider, props.icon?.kind, props.icon?.value],
  () => {
    imageFailed.value = false;
  },
);

const image = computed(() =>
  Object.hasOwn(providerArtwork, props.provider)
    ? providerArtwork[props.provider as keyof typeof providerArtwork]
    : undefined,
);

const customImageUrl = computed(() =>
  props.icon?.kind === 'image_url' && props.icon.value && !imageFailed.value
    ? props.icon.value
    : undefined,
);
const customEmoji = computed(() =>
  props.icon?.kind === 'emoji' && props.icon.value ? props.icon.value : undefined,
);
const preset = computed(() => (props.icon?.kind === 'preset' ? props.icon.value : undefined));
</script>

<template>
  <span
    class="provider-brand"
    :class="{ compact }"
    :data-provider="provider"
    :style="{ '--brand-size': (size ?? 31) + 'px' }"
    aria-hidden="true"
  >
    <img
      v-if="customImageUrl"
      :src="customImageUrl"
      alt=""
      draggable="false"
      @error="imageFailed = true"
    />
    <span v-else-if="customEmoji" class="provider-brand-emoji">{{ customEmoji }}</span>
    <i-lucide-search v-else-if="preset === 'search'" />
    <i-lucide-sparkles v-else-if="preset === 'sparkles'" />
    <i-lucide-database v-else-if="preset === 'database'" />
    <i-lucide-compass v-else-if="preset === 'compass'" />
    <i-lucide-bolt v-else-if="preset === 'bolt'" />
    <i-lucide-terminal v-else-if="preset === 'terminal'" />
    <i-lucide-layers v-else-if="preset === 'layers'" />
    <i-lucide-globe v-else-if="preset === 'globe'" />
    <img v-else-if="image" :src="image" alt="" draggable="false" />
    <i-lucide-globe v-else />
  </span>
</template>

<style scoped>
.provider-brand {
  width: var(--brand-size, 20px);
  height: var(--brand-size, 20px);
  flex: none;
  display: inline-grid;
  place-items: center;
  background: #fff;
  border-radius: 29%;
  overflow: hidden;
  box-shadow:
    inset 0 0 0 1px rgba(15, 23, 42, 0.08),
    0 1px 3px rgba(15, 23, 42, 0.06);
}

.provider-brand img,
.provider-brand svg {
  display: block;
  width: var(--mark, 84%);
  height: var(--mark, 84%);
  border-radius: 22%;
  object-fit: contain;
}

.provider-brand-emoji {
  font-size: calc(var(--brand-size, 20px) * 0.56);
  line-height: 1;
}

.provider-brand[data-provider='bing'] {
  --mark: 74%;
}
.provider-brand:is(
  [data-provider='yahoo_jp'],
  [data-provider='seznam'],
  [data-provider='exa'],
  [data-provider='tavily']
),
.provider-brand.compact {
  --mark: 100%;
}
.provider-brand.compact {
  box-shadow: none;
}
.provider-brand.compact[data-provider='duckduckgo'] {
  --mark: 96%;
}
</style>
