<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { saveSettings, settings } from '../../lib/settings'
import { failures, track } from '../../lib/saves'

// Custom instructions are edited as a local draft and saved explicitly, so a failed save never
// replaces what is in the box. The draft follows the stored value until it is edited.
const text = ref(settings.value.systemPrompt)
const edited = ref(false)
const saving = ref(false)
// Once stored (here, by the banner's Retry or by another panel) the draft follows again.
watch(() => settings.value.systemPrompt, v => {
  if (saving.value) return
  if (v === text.value) edited.value = false
  else if (!edited.value) text.value = v
})
const dirty = computed(() => edited.value && text.value !== settings.value.systemPrompt)
defineExpose({ dirty })

// Failing until a save succeeds, from here or from the banner's Retry.
const failed = computed(() => failures.has('instructions'))
async function save() {
  if (saving.value) return
  if (text.value === settings.value.systemPrompt) { edited.value = false; return }
  saving.value = true
  const value = text.value
  try {
    const ok = await track('instructions', { kind: 'settings', label: 'Custom instructions' }, async () => {
      settings.value.systemPrompt = value
      await saveSettings()
    })
    if (ok && text.value === value) edited.value = false
  } finally {
    saving.value = false
  }
}

function discard() {
  text.value = settings.value.systemPrompt
  edited.value = false
}
</script>

<template>
  <form class="min-h-full flex flex-col" @submit.prevent="save">
    <div class="flex-1 p-4 space-y-3">
      <UFormField label="Custom instructions" description="Sent to your provider with every message, in every chat.">
        <UTextarea v-model="text" :rows="6" autoresize :maxrows="16" class="w-full" placeholder="Added to every conversation, e.g. “Answer in Spanish.”" @update:model-value="edited = true" />
      </UFormField>
      <p v-if="failed" role="alert" class="text-sm text-error" data-editor-error>Not saved. Your text is still here: try Save again.</p>
    </div>
    <div class="sticky bottom-0 flex items-center justify-end gap-2 px-4 py-3 border-t border-default bg-default">
      <UButton label="Discard" color="neutral" variant="ghost" :disabled="!dirty || saving" @click="discard" />
      <UButton type="submit" label="Save" :loading="saving" :disabled="!dirty || saving" />
    </div>
  </form>
</template>
