<script setup lang="ts">
import { computed } from 'vue';
import { providerArtwork } from './provider-artwork';

const props = defineProps<{
  provider: string;
  size?: number;
  compact?: boolean;
}>();

const image = computed(() =>
  Object.hasOwn(providerArtwork, props.provider)
    ? providerArtwork[props.provider as keyof typeof providerArtwork]
    : undefined,
);
</script>

<template>
  <span
    class="provider-brand"
    :class="{ compact }"
    :data-provider="provider"
    :style="{ '--brand-size': (size ?? 31) + 'px' }"
    aria-hidden="true"
  >
    <img v-if="image" :src="image" alt="" draggable="false" />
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
