<script setup lang="ts">
const props = withDefaults(
  defineProps<{
    backward?: boolean;
    scrollOffset?: number;
    heading?: boolean;
    motion?: 'slide' | 'soft';
  }>(),
  { motion: 'slide' },
);

const running = new Map<Element, Animation>();

function stop(element: Element, commit = false) {
  const animation = running.get(element);
  if (!animation) return;
  try {
    if (commit) animation.commitStyles();
    animation.cancel();
  } catch {
    // The browser can cancel an animation while Vue is removing its element.
  }
  running.delete(element);
}

function play(element: Element, done: () => void, leaving: boolean) {
  stop(element, true);
  if (leaving) {
    element.setAttribute('inert', '');
    if (element instanceof HTMLElement) {
      element.style.position = 'absolute';
      element.style.inset = `${-(props.scrollOffset ?? 0)}px 0 auto`;
    }
  }
  if (!element.animate || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    done();
    return;
  }

  const soft = props.motion === 'soft';
  const distance = (props.backward ? -12 : 12) * (leaving ? -1 : 1) * (soft ? 0.35 : 1);
  const edge = {
    opacity: 0,
    transform: `translateY(${distance}px) scale(${props.heading ? 0.97 : 1})`,
    filter: soft ? `blur(${leaving ? 2 : 3}px)` : 'none',
  };
  const animation = element.animate(
    leaving
      ? [
          { opacity: 1, transform: 'none', filter: 'none' },
          { ...edge, offset: 1 },
        ]
      : [edge, { opacity: 1, transform: 'none', filter: 'none' }],
    {
      duration: leaving ? (soft ? 120 : 160) : soft ? 220 : 290,
      easing: leaving ? 'ease-out' : 'cubic-bezier(0.24, 0.72, 0.24, 1)',
      fill: leaving ? 'forwards' : 'none',
    },
  );
  running.set(element, animation);
  const finish = () => {
    if (running.get(element) === animation) running.delete(element);
    done();
  };
  animation.finished.then(finish, finish);
}

function enter(element: Element, done: () => void) {
  play(element, done, false);
}

function leave(element: Element, done: () => void) {
  play(element, done, true);
}

function interrupt(element?: Element) {
  if (element) {
    stop(element, true);
    return;
  }
  for (const item of running.keys()) stop(item, true);
}
</script>

<template>
  <div class="view-stack">
    <Transition :css="false" @enter="enter" @leave="leave" @enter-cancelled="interrupt">
      <slot />
    </Transition>
  </div>
</template>

<style scoped>
.view-stack {
  position: relative;
  min-width: 0;
}
</style>
