<script setup lang="ts">
import { ref, watch } from 'vue';
import { teamSources } from '../board-items';
import { useOptionsI18n } from '../i18n';
import SiteIcon from './SiteIcon.vue';

const props = defineProps<{ chapter: number; restart?: number; still?: boolean }>();
const { t } = useOptionsI18n();
const sections = ['boardOutlineCode', 'boardOutlineDocs', 'boardOutlinePapers'] as const;
const direction = ref('forward');
watch(
  () => props.chapter,
  (next, previous) => {
    direction.value =
      next < previous && !(previous === sections.length && next === 0) ? 'back' : 'forward';
  },
);
</script>

<template>
  <span class="research-desk" :class="{ still }" :data-direction="direction">
    <Transition name="leaf">
      <span
        :key="chapter"
        class="research-page"
        :data-page="teamSources[chapter]?.icon ?? 'outline'"
        :style="{ '--source': teamSources[chapter]?.color ?? '#169d84' }"
      >
        <template v-if="chapter < sections.length">
          <span :key="'progress-' + restart" class="read-progress" />
          <span :key="'rail-' + restart" class="read-rail" />
          <span :key="'body-' + restart" class="reading">
            <template v-if="chapter === 0">
              <span class="repo-name"
                ><i-lucide-book-marked />webgpu <span>/</span> <strong>webgpu-samples</strong></span
              >
              <span class="files"
                ><i-lucide-git-branch />main<i-lucide-folder-closed />sample<i-lucide-chevron-right />helloTriangle</span
              >
              <span class="code-sample">
                <span class="filename"><i-lucide-code-xml /> main.ts</span>
                <code><em>const</em> pass = encoder.<b>beginRenderPass</b>(...)</code>
                <code>pass.<b>setPipeline</b>(pipeline)</code>
                <code class="mark">pass.<b>draw</b>(<em>3</em>)</code>
                <code>pass.<b>end</b>()</code>
                <code>device.queue.<b>submit</b>(...)</code>
                <svg class="triangle" viewBox="0 0 90 83" fill="none">
                  <path d="M45 4 86 77H4Z" fill="#4ad5c4" />
                  <path d="M45 4 45 55 4 77Z" fill="#80baff" />
                  <path d="M4 77 45 55 86 77Z" fill="#3087fe" />
                  <path d="M45 4 86 77H4Z" stroke="#f4fbff" stroke-width="1.4" />
                </svg>
              </span>
            </template>
            <template v-else-if="chapter === 1">
              <span class="crumb"
                >Web APIs <i-lucide-chevron-right /> GPU <i-lucide-chevron-right /> WebGPU</span
              >
              <strong class="article-heading">GPU: requestAdapter()</strong>
              <span class="copy-lines"><i /><i /></span>
              <strong class="doc-subhead">Syntax</strong>
              <code class="syntax"><b>await</b> gpu.requestAdapter()</code>
              <strong class="doc-subhead">Return value</strong>
              <span class="return-value"
                ><code>GPUAdapter</code> <span>or</span> <code class="mark">null</code
                ><i-lucide-bookmark-check
              /></span>
              <span class="copy-lines"><i /><i /></span>
            </template>
            <template v-else>
              <span class="preprint"><i-lucide-file-text />cs.DC <span>·</span> WebGPU</span>
              <strong class="article-heading">WebGPU benchmarks</strong>
              <span class="abstract"
                ><span class="copy-lines"><i /><i /><i /></span
                ><span class="copy-lines"><i /><i /><i /></span
              ></span>
              <strong class="methods">{{ t('boardPaperMethods') }}</strong>
              <span class="experiment">
                <svg viewBox="0 0 104 55" fill="none">
                  <path d="M6 5V50H100M6 20H100M6 35H100" stroke="currentColor" opacity=".26" />
                  <g
                    v-for="(height, index) in [11, 23, 18, 33, 42]"
                    :key="index"
                    :style="{ '--i': index }"
                  >
                    <rect
                      :x="13 + index * 18"
                      :y="49 - height"
                      width="6"
                      :height="height"
                      rx="1.2"
                      fill="#0bb987"
                    />
                    <rect
                      :x="20 + index * 18"
                      :y="51 - height * 0.7"
                      width="6"
                      :height="height * 0.7 - 2"
                      rx="1.2"
                      fill="#679efa"
                    />
                  </g>
                </svg>
                <span class="conditions"
                  ><b>GPU</b><span class="copy-lines"><i /></span><b>Workload</b
                  ><span class="copy-lines"><i /></span><b class="mark">Latency</b
                  ><span class="copy-lines"><i /></span
                ></span>
              </span>
            </template>
          </span>
        </template>
        <template v-else>
          <strong class="draft-title"
            ><i-lucide-file-pen-line />{{ t('boardArticleTitle') }}</strong
          >
          <span
            v-for="(source, index) in teamSources"
            :key="source.domain + restart"
            class="draft-line"
            :style="{ '--i': index }"
          >
            <SiteIcon :site="source" /><span>{{ t(sections[index]) }}</span
            ><i-lucide-check />
          </span>
        </template>
      </span>
    </Transition>
  </span>
</template>

<style scoped>
.research-desk {
  --dir: 1;
  position: relative;
  flex: 1;
  min-height: 0;
  overflow: clip;
  perspective: 730px;
  isolation: isolate;
  text-align: left;
  font-size: 3.5cqi;
  line-height: 1.24;
  border-radius: 3.6cqi;
  background: var(--surface-sunken);
}
.research-desk[data-direction='back'] {
  --dir: -1;
}
.research-page {
  position: absolute;
  inset: 0;
  border-radius: inherit;
  overflow: hidden;
  color: var(--ink);
  background: var(--surface-sunken);
  backface-visibility: hidden;
  transform-origin: 50% 100%;
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--line) 70%, transparent);
}
.leaf-enter-active,
.leaf-leave-active {
  transition:
    transform 690ms cubic-bezier(0.25, 0.03, 0.13, 1),
    opacity 0.34s var(--arc);
}
.leaf-leave-active {
  z-index: 1;
  transition:
    transform 0.61s cubic-bezier(0.42, 0, 0.23, 1),
    opacity 0.27s ease-in 0.18s;
}
.leaf-leave-active::after {
  content: '';
  position: absolute;
  inset: 0;
  background: linear-gradient(111deg, transparent 7%, #fff6 44%, #fff0 70%);
  animation: sheen 0.54s var(--arc) both;
}
.leaf-enter-from {
  opacity: 0;
  transform: translate3d(calc(27% * var(--dir)), 6%, -80px) rotateY(calc(27deg * var(--dir)))
    rotateZ(calc(5deg * var(--dir)));
}
.leaf-leave-to {
  opacity: 0;
  transform: translate3d(calc(-52% * var(--dir)), -8%, 42px) rotateY(calc(-57deg * var(--dir)))
    rotateZ(calc(-7deg * var(--dir)));
}
@keyframes sheen {
  from {
    translate: 77% 0;
  }
  to {
    translate: -68% 0;
  }
}
.read-progress,
.read-rail {
  position: absolute;
  z-index: 1;
  background: var(--source);
  border-radius: 8px;
}
.read-progress {
  inset: 0 2% auto;
  height: max(2px, 0.76cqi);
  transform-origin: left;
  animation: load-page 1.35s var(--arc) both;
}
@keyframes load-page {
  0% {
    transform: scaleX(0.06);
  }
  42% {
    transform: scaleX(0.53);
  }
  70% {
    transform: scaleX(0.7);
    opacity: 0.98;
  }
  100% {
    transform: none;
    opacity: 0;
  }
}
.read-rail {
  top: 10%;
  right: 1.4cqi;
  width: max(2px, 0.9cqi);
  height: 29%;
  opacity: 0.66;
  animation: rail 2.08s 1.06s var(--arc) both;
}
.reading {
  position: relative;
  display: flex;
  flex-direction: column;
  justify-content: space-evenly;
  height: 154%;
  padding: 1.7cqi 5cqi 2cqi 4.3cqi;
  animation: scroll-page 2.08s 1.06s var(--arc) both;
}
@keyframes scroll-page {
  0% {
    transform: translateY(0);
  }
  46%,
  56% {
    transform: translateY(-15%);
  }
  100% {
    transform: translateY(-35%);
  }
}
@keyframes rail {
  0% {
    transform: translateY(0);
  }
  46%,
  56% {
    transform: translateY(75%);
  }
  100% {
    transform: translateY(172%);
  }
}
.research-page
  :is(.repo-name, .files, .filename, .crumb, .return-value, .preprint, .draft-title, .draft-line) {
  display: flex;
  align-items: center;
  gap: 1.7cqi;
  white-space: nowrap;
}
.research-page svg {
  width: 1.08em;
  height: 1.08em;
  flex: none;
}
.repo-name {
  color: var(--accent-text);
  font-size: 4.15cqi;
}
.repo-name span,
.repo-name svg {
  color: var(--ink-secondary);
}
.files {
  font-size: 3.05cqi;
  color: var(--ink-secondary);
}
.files svg:nth-child(2) {
  color: #4b98ec;
  fill: currentColor;
  margin-left: 2cqi;
}
.code-sample {
  position: relative;
  display: grid;
  align-items: center;
  height: 60%;
  padding: 1.6cqi 3.5cqi;
  color: #dce9f8;
  background: linear-gradient(115deg, #172536, #1d3145);
  border-radius: 2.4cqi;
}
.research-page code {
  font: 500 3.04cqi/1.3 var(--font-mono);
  white-space: nowrap;
}
.filename {
  color: #9ab4cf;
  font-size: 3.04cqi;
}
.code-sample b {
  color: #85d6ff;
  font-weight: 550;
}
.code-sample em {
  color: #ffb28c;
  font-style: normal;
}
.mark {
  position: relative;
  isolation: isolate;
  width: max-content;
}
.mark::before {
  content: '';
  position: absolute;
  z-index: -1;
  inset: -0.44cqi -1.05cqi;
  background: color-mix(in srgb, var(--source) 28%, transparent);
  transform-origin: left;
  border-radius: 0.8cqi;
  animation: annotate 0.64s 2.65s var(--arc) both;
}
@keyframes annotate {
  from {
    transform: scaleX(0);
  }
  to {
    transform: scaleX(1);
  }
}
.code-sample .triangle {
  position: absolute;
  width: 17cqi;
  height: 17cqi;
  right: 4.7cqi;
  top: 42%;
  animation: render 0.78s 2.52s var(--spring) both;
}
@keyframes render {
  from {
    opacity: 0;
    transform: scale(0.65) rotateY(-57deg) rotateZ(-12deg);
  }
  to {
    opacity: 1;
    transform: none;
  }
}
.research-page[data-page='mdn'] {
  background: light-dark(#f3f7fc, #222b37);
}
.crumb,
.preprint {
  color: var(--ink-secondary);
  font-size: 3.2cqi;
}
.article-heading {
  font-size: 5.15cqi;
  letter-spacing: -0.03em;
  font-weight: 680;
}
.copy-lines {
  display: grid;
  gap: 1.42cqi;
}
.copy-lines i {
  background: color-mix(in srgb, var(--ink) 17%, transparent);
  height: 1.08cqi;
  border-radius: 6px;
}
.copy-lines i:nth-child(2) {
  width: 84%;
}
.copy-lines i:nth-child(3) {
  width: 54%;
}
.doc-subhead {
  font-size: 4cqi;
}
.research-page .syntax {
  padding: 1.6cqi 2.6cqi;
  background: color-mix(in srgb, var(--accent) 9%, var(--surface-raised));
  border-left: 0.8cqi solid var(--accent);
  border-radius: 0 1.3cqi 1.3cqi 0;
}
.syntax b,
.return-value code {
  color: var(--accent-text);
}
.return-value svg {
  color: var(--success-text);
  margin-left: 1.8cqi;
}
.return-value code {
  font-size: 3.6cqi;
}
.research-page[data-page='arxiv'] {
  background: light-dark(#fff9f2, #2d2928);
}
.preprint {
  color: light-dark(#9d3734, #ffaba5);
}
.research-page[data-page='arxiv'] .article-heading {
  font:
    bold 5.5cqi/1.1 Georgia,
    serif;
}
.abstract,
.experiment {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 3cqi;
}
.experiment {
  align-items: center;
}
.experiment svg {
  width: 100%;
  height: auto;
}
.experiment g {
  transform-origin: 50% 90%;
  animation: plot 0.68s calc(1.85s + var(--i) * 65ms) var(--spring) both;
}
@keyframes plot {
  from {
    transform: scaleY(0.05);
  }
  to {
    transform: none;
  }
}
.conditions {
  display: grid;
  grid-template-columns: max-content 1fr;
  gap: 1.7cqi;
  font-size: 2.85cqi;
  align-items: center;
}
.conditions b {
  font-weight: 530;
}
.research-page[data-page='outline'] {
  display: flex;
  flex-direction: column;
  justify-content: space-evenly;
  padding: 2.5cqi 5cqi;
  background: linear-gradient(120deg, light-dark(#ecfaf5, #17332d), var(--surface-sunken));
}
.draft-title {
  font-size: 4.7cqi;
  letter-spacing: -0.03em;
}
.draft-line {
  --site-icon-size: 4.7cqi;
  font-size: 3.7cqi;
  padding: 0.85cqi 0;
  animation: file-in 0.58s calc(0.38s + var(--i) * 0.19s) var(--arc) backwards;
}
.draft-line > svg {
  color: var(--success-text);
  margin-left: auto;
}
@keyframes file-in {
  from {
    opacity: 0.22;
    transform: translate(4cqi, 1cqi);
  }
  to {
    opacity: 1;
    transform: none;
  }
}
.still .research-page *,
.still .mark::before,
.still .leaf-leave-active::after {
  animation: none;
}
.still .reading {
  transform: translateY(-35%);
}
.still :is(.read-progress, .read-rail) {
  display: none;
}
@media (prefers-reduced-motion: reduce) {
  .reading {
    transform: translateY(-35%);
  }
  .read-progress,
  .read-rail {
    display: none;
  }
}
</style>
