<script setup lang="ts">
defineProps<{ scene: number }>();
</script>

<template>
  <svg aria-hidden="true" viewBox="0 0 92 144" preserveAspectRatio="xMidYMid slice">
    <g v-if="scene === 0">
      <path fill="#ffe3cf" d="M0 0h92v144H0z" />
      <circle cx="60" cy="36" r="19" fill="#ff8f72" />
      <path fill="#fff1db" d="M0 84 24 67l18 15 18-13L92 52v92H0z" />
      <path fill="#ffb996" d="M0 68q14-10 27 3l37 38 28-23v58H0z" />
      <path fill="#ed8666" d="M0 126q12-21 32-23t33-13l27-13v67H0Z" />
      <path fill="#ce6554" d="M0 143q35-19 51-17t41-8v30H0Z" />
      <path
        d="M15 38q6-3 11 3 0-7 9-8m-7-9q4-3 7 1 2-5 7-6"
        fill="none"
        stroke="#b76648"
        stroke-width="1.4"
        stroke-linecap="round"
      />
    </g>
    <g v-else-if="scene === 1">
      <path fill="#c8e4ff" d="M0 0h92v144H0z" />
      <circle cx="28" cy="33" r="16" fill="#fff8e6" />
      <path fill="#fff" opacity=".74" d="M38 44h63V31h-7q-11-17-23-3-13-1-17 9-13-1-16 7Z" />
      <path d="m0 89 25-35 19 24 43-55 12 32v89H0Z" fill="#8fbded" />
      <path fill="#507fd1" d="M-4 116 54 31l46 70v45H0Z" />
      <path fill="#f6fbff" d="M54 31 32 64 47 58l5 7 9-8 17 12Z" />
      <path fill="#2b61ac" d="m0 112 37-42 40 64 15-9v19H0Z" />
      <path fill="#234986" d="m0 141 19-31 19 12 13-16 20-15 23-18v71H0z" />
      <path fill="#96d8fc" d="M0 130q40-7 92-5v19H0Z" />
    </g>
    <g v-else-if="scene === 2">
      <path fill="#f6e6b6" d="M0 0h92v144H0z" />
      <circle cx="28" cy="37" r="17" fill="#fffbe7" />
      <path fill="#93c4a4" d="M0 89q12-19 32-22t60-31v108H0Z" />
      <path fill="#62a688" d="M0 101q27-25 47-18t45-17v78H0Z" />
      <path fill="#218574" d="M0 112q19-16 42-9t50 5v36H0Z" />
      <path
        fill="#f9f6c9"
        d="M65 81q-34 11-15 18t-3 22q-12 6-6 25H21q-2-19 21-29t2-17q-17-8 21-19Z"
      />
      <path fill="#13615d" d="m75 82 8 23h-6l8 16H64l7-16h-5ZM13 95l6 17h-4l5 12H5l5-12H7Z" />
    </g>
    <g v-else>
      <path fill="#cbecf7" d="M0 0h92v144H0z" />
      <circle cx="62" cy="30" r="18" fill="#fff9df" />
      <path fill="#7fc1ca" d="m0 78 31-30 25 28 36-24v60H0Z" />
      <path fill="#218e9a" d="M0 54q22 4 38 25t54 11v54H0Z" />
      <path fill="#69c9cf" d="M0 98h92v46H0Z" />
      <path fill="#fbfaf4" d="M37 88h21l-5 6H41ZM48 63v23H36Z" />
      <path
        d="M9 108h32m14 9h21m-61 10h24m15-21h6"
        stroke="#def4ec"
        stroke-linecap="round"
        stroke-width="2"
      />
    </g>
  </svg>
</template>
