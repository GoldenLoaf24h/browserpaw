<script setup lang="ts">
import { computed } from 'vue';
import type { SearchProviderConfigView } from 'chrome-mcp-shared';
import type { PluginSite } from '../plugin-sites';
import ProviderBrandIcon from './ProviderBrandIcon.vue';
import SiteIcon from './SiteIcon.vue';

const props = defineProps<{ providers: SearchProviderConfigView[]; sites: PluginSite[] }>();
const marks = computed(() =>
  props.providers.length
    ? props.providers.slice(0, 3).map((item) => ({
        key: `provider:${item.provider}`,
        provider: item.provider,
        icon: item.customApi?.icon,
        site: null,
      }))
    : props.sites
        .slice(0, 3)
        .map((site) => ({ key: `site:${site.key}`, provider: null, icon: undefined, site })),
);

function pileStyle(index: number, total: number) {
  const configs: Record<number, { stack: number[]; push: number[]; turn: number[] }> = {
    1: { stack: [1], push: [0], turn: [-4] },
    2: { stack: [2, 1], push: [-37, 37], turn: [-11, 11] },
    3: { stack: [1, 3, 2], push: [-63, 0, 63], turn: [-17, -2, 16] },
  };
  const set = configs[total] ?? configs[1];
  const push = set.push[index] ?? 0;
  const raised = total === 1 ? 0 : Math.abs(push) > 52 ? 7 : -8;
  return {
    '--z': String(set.stack[index] ?? 1),
    '--push': `${push}%`,
    '--raise': `${raised}%`,
    '--turn': `${set.turn[index] ?? 0}deg`,
    '--lag': `${index * 30}ms`,
  };
}
</script>

<template>
  <span class="bp-art-box" aria-hidden="true">
    <TransitionGroup tag="span" class="bp-pile" name="fan" appear>
      <i-lucide-search v-if="!marks.length" key="empty" class="bp-none-icon" />
      <span
        v-for="(item, idx) in marks"
        :key="item.key"
        class="bp-brand-token"
        :style="pileStyle(idx, marks.length)"
      >
        <ProviderBrandIcon
          v-if="item.provider"
          :provider="item.provider"
          :icon="item.icon"
          compact
        />
        <SiteIcon v-else-if="item.site" :site="item.site" />
      </span>
    </TransitionGroup>
  </span>
</template>

<style scoped>
.bp-art-box {
  position: relative;
  display: grid;
  place-items: center;
  grid-column: 1;
  grid-row: 1 / -1;
  width: 100%;
  height: 100%;
  pointer-events: none;
  container: pile / inline-size;
}

.bp-pile {
  width: 100%;
  height: 100%;
  position: relative;
  display: grid;
  place-items: center;
  isolation: isolate;
  --token: min(40cqi, var(--fan-size, 36px));
  --site-icon-size: calc(var(--token) * 0.67);
}

.bp-pile::before {
  content: '';
  position: absolute;
  top: 75%;
  width: 80%;
  height: 20%;
  border-radius: 50%;
  background: radial-gradient(ellipse at center, rgba(15, 23, 42, 0.18), transparent 69%);
  filter: blur(3px);
}

.bp-brand-token .provider-brand {
  width: 72%;
  height: 72%;
}

.bp-brand-token {
  --hover: var(--fan-spread, 1);
  --rsp: var(--fan-turn, 1);
  display: grid;
  place-items: center;
  position: absolute;
  top: 50%;
  left: 50%;
  width: var(--token);
  height: var(--token);
  z-index: var(--z);
  background: var(--surface-raised);
  border-radius: 30%;
  box-shadow:
    inset 0 0 0 1px var(--line),
    inset 0 -3px 0 rgba(15, 23, 42, 0.045),
    0 1px 3px rgba(15, 23, 42, 0.06),
    0 6px 12px -3px rgba(15, 23, 42, 0.14);
  transform: translate(
      calc(-50% + var(--push) * var(--hover)),
      calc(-50% + var(--raise) - var(--lift-y, 0px))
    )
    rotate(calc(var(--turn) * var(--rsp)));
  transition:
    transform 510ms cubic-bezier(0.18, 1.21, 0.29, 1),
    box-shadow 400ms,
    scale 370ms var(--ease-out),
    opacity 220ms;
  transition-delay: var(--lag);
}
.bp-none-icon {
  position: absolute;
  color: var(--ink-tertiary);
  width: 32px;
  height: 32px;
}
.fan-enter-from,
.fan-leave-to {
  scale: 0.72;
  opacity: 0;
  translate: 0 8px;
}
.fan-enter-active,
.fan-leave-active {
  transition:
    transform 460ms cubic-bezier(0.18, 1.21, 0.29, 1),
    scale 320ms var(--ease-out),
    translate 320ms var(--ease-out),
    opacity 220ms var(--ease-out);
}
@media (prefers-reduced-motion: reduce) {
  .bp-brand-token,
  .fan-enter-active,
  .fan-leave-active {
    transition: none;
  }
}
</style>
