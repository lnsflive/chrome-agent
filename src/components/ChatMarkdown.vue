<script setup lang="ts">
import { computed } from 'vue'
import { defineMarkdownComponent } from '@comark/vue'
import { MASK } from '../lib/redact'

// comark's Markdown has an async setup(), which only renders inside <Suspense>.
// Nuxt provides one at the root; a plain Vue app has to add it. One per block, so a
// message being parsed never holds back the rest of the list.
const Markdown = defineMarkdownComponent({ name: 'ChatMarkdownInner', class: '*:first:mt-0 *:last:mb-0' })

const props = defineProps<{ value: string, streaming?: boolean }>()
// comark's Markdown reads [text] as a span and {{ }} as a binding, so a redaction mark or a vault
// placeholder in a reply would lose its brackets on screen. Escaped here, for display only.
// Code spans and blocks are left as they are: they already show their text literally.
const escape = (t: string) => t
  .replaceAll(MASK, MASK.replace(/[[\]]/g, m => `\\${m}`))
  .replace(/\{\{(vault|env):([A-Za-z0-9_]+)\}\}/g, (_, k, n) => `\\{\\{${k}:${n}\\}\\}`)
const shown = computed(() => props.value.split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/).map((t, i) => i % 2 ? t : escape(t)).join(''))
</script>

<template>
  <Suspense>
    <Markdown :value="shown" :streaming="streaming" />
    <template #fallback>
      <p class="whitespace-pre-wrap">{{ value }}</p>
    </template>
  </Suspense>
</template>
