<script setup lang="ts" generic="T extends string">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';

export type SelectSwatch =
  'auto' | 'light' | 'dark' | 'blocklist' | 'allowlist' | 'lang-auto' | 'lang-zh' | 'lang-en';

const props = defineProps<{
  id: string;
  label: string;
  modelValue: T;
  options: readonly { value: T; label: string; swatch?: SelectSwatch; badge?: string }[];
  disabled?: boolean;
  describedBy?: string;
  opensUp?: boolean;
}>();
const emit = defineEmits<{ 'update:modelValue': [value: T] }>();

const root = ref<HTMLElement>();
const open = ref(false);
const highlighted = ref(0);
const selected = computed(() => props.options.findIndex(({ value }) => value === props.modelValue));
const activeOption = computed(() => props.options[selected.value]);
const listId = computed(() => props.id + '-choices');
const optionId = (index: number) => listId.value + '-' + index;

function reveal(index = selected.value) {
  if (props.disabled) return;
  highlighted.value = Math.max(0, index);
  open.value = true;
}

function dismiss() {
  open.value = false;
}

function choose(index: number) {
  const option = props.options[index];
  if (open.value && option && !props.disabled) emit('update:modelValue', option.value);
  dismiss();
}

function onKey(event: KeyboardEvent) {
  const last = props.options.length - 1;
  switch (event.key) {
    case 'Enter':
    case ' ':
      if (open.value) choose(highlighted.value);
      else reveal();
      break;
    case 'ArrowDown':
    case 'ArrowUp':
      if (open.value) {
        const offset = event.key === 'ArrowDown' ? 1 : -1;
        highlighted.value = Math.min(last, Math.max(0, highlighted.value + offset));
      } else reveal();
      break;
    case 'Home':
    case 'End':
      reveal(event.key === 'Home' ? 0 : last);
      break;
    case 'Escape':
      if (!open.value) return;
      event.stopPropagation();
      dismiss();
      break;
    default:
      return;
  }
  event.preventDefault();
}

function dismissOutside(event: PointerEvent) {
  if (event.target instanceof Node && !root.value?.contains(event.target)) dismiss();
}

watch(
  () => props.disabled,
  (disabled) => {
    if (disabled) dismiss();
  },
);
onMounted(() => document.addEventListener('pointerdown', dismissOutside));
onUnmounted(() => document.removeEventListener('pointerdown', dismissOutside));
</script>

<template>
  <div ref="root" class="select-field" :class="{ 'opens-up': opensUp }" :data-open="open">
    <label :id="id + '-label'" :for="id">{{ label }}</label>
    <div class="select-anchor">
      <button
        :id="id"
        type="button"
        role="combobox"
        class="select-trigger"
        :aria-labelledby="id + '-label ' + id + '-value'"
        :aria-describedby="describedBy"
        :aria-controls="listId"
        :aria-expanded="open"
        :aria-activedescendant="open ? optionId(highlighted) : undefined"
        :disabled="disabled"
        @click="open ? dismiss() : reveal()"
        @keydown="onKey"
        @blur="dismiss"
      >
        <span class="select-current">
          <span
            v-if="activeOption?.swatch"
            class="select-swatch"
            :data-swatch="activeOption.swatch"
            aria-hidden="true"
            >{{ activeOption.badge ?? '' }}</span
          >
          <span :id="id + '-value'" class="select-label">{{ activeOption?.label }}</span>
        </span>
        <i-lucide-chevron-down aria-hidden="true" />
      </button>
      <div
        :id="listId"
        class="select-menu"
        role="listbox"
        :aria-labelledby="id + '-label'"
        :aria-hidden="!open"
        :inert="!open"
      >
        <div
          v-for="(option, index) in options"
          :id="optionId(index)"
          :key="option.value"
          class="select-option"
          role="option"
          :aria-selected="selected === index"
          :data-highlighted="highlighted === index"
          @mouseenter="highlighted = index"
          @mousedown.prevent
          @click="choose(index)"
        >
          <span class="select-option-main">
            <span
              v-if="option.swatch"
              class="select-swatch"
              :data-swatch="option.swatch"
              aria-hidden="true"
              >{{ option.badge ?? '' }}</span
            >
            <span>{{ option.label }}</span>
          </span>
          <i-lucide-check v-if="selected === index" aria-hidden="true" />
        </div>
      </div>
    </div>
  </div>
</template>
