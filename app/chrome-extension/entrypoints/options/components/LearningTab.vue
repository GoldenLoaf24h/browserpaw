<script setup lang="ts">
import { useOptionsCenterContext } from '../composables/useOptionsCenter';
import LearningPanel from './LearningPanel.vue';

const { applyMarketplaceState } = useOptionsCenterContext();
</script>

<template>
  <LearningPanel @marketplace-updated="applyMarketplaceState" />
</template>
