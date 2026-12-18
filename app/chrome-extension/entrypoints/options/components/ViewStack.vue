<script setup lang="ts">
const props = defineProps<{ backward?: boolean; scrollOffset?: number; heading?: boolean }>();

let entering: Animation | undefined;

function play(element: Element, done: () => void, leaving: boolean) {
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

  const distance = (props.backward ? -12 : 12) * (leaving ? -1 : 1);
  const edge = {
    opacity: 0,
    transform: `translateY(${distance}px) scale(${props.heading ? 0.97 : 1})`,
  };
  const animation = element.animate(
    leaving ? [{ ...edge, offset: 1 }] : [edge, { opacity: 1, transform: 'none' }],
    {
      duration: leaving ? 160 : 290,
      easing: leaving ? 'ease-out' : 'cubic-bezier(0.24, 0.72, 0.24, 1)',
      fill: leaving ? 'forwards' : 'none',
    },
  );
  if (!leaving) entering = animation;
  const finish = () => {
    if (entering === animation) entering = undefined;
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

function interrupt() {
  if (entering?.playState !== 'running') return;
  entering.commitStyles();
  entering.cancel();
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
