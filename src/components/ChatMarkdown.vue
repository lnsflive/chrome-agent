<script setup lang="ts">
import { defineMarkdownComponent } from '@comark/vue'

// comark's Markdown has an async setup(), which only renders inside <Suspense>.
// Nuxt provides one at the root; a plain Vue app has to add it. One per block, so a
// message being parsed never holds back the rest of the list.
const Markdown = defineMarkdownComponent({ name: 'ChatMarkdownInner', class: '*:first:mt-0 *:last:mb-0' })

defineProps<{ value: string, streaming?: boolean }>()
</script>

<template>
  <Suspense>
    <Markdown :value="value" :streaming="streaming" />
    <template #fallback>
      <p class="whitespace-pre-wrap">{{ value }}</p>
    </template>
  </Suspense>
</template>
