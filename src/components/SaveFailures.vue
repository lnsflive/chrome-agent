<script setup lang="ts">
import { computed, ref } from 'vue'
import { failures, type Failure } from '../lib/saves'

// Every save that is failing right now, with Retry. Shown above the chat and over Settings until
// each record's latest write succeeds. Messages never quote the error: it can contain the data.
const props = defineProps<{ chatId: string | null }>()
const emit = defineEmits<{ export: [], retried: [] }>()

// Saves refused only because history is locked are not listed: the locked screen says so, and
// they are written after unlock.
const list = computed(() => [...failures.values()].filter(f => !f.locked))
const full = computed(() => list.value.some(f => f.full))
const thisChat = computed(() => list.value.some(f => f.chatId && f.chatId === props.chatId && (f.kind === 'chat' || f.kind === 'draft')))

const what = (f: Failure) => {
  if (f.kind === 'chat') return f.chatId === props.chatId ? 'This chat' : 'Another chat'
  if (f.kind === 'draft') return f.chatId === props.chatId ? 'What you typed here' : 'A draft in another chat'
  if (f.kind === 'models') return f.label
  return f.label
}

const title = computed(() => full.value ? 'Storage is full: not everything is saved' : 'Some changes could not be saved')
const description = computed(() => {
  const items = list.value.map(what).join(', ')
  const keep = thisChat.value ? ' They stay here while the panel is open. Closing the panel loses them.' : ''
  const editor = list.value.some(f => f.editor) ? ' Save again from the open editor.' : ''
  const space = full.value ? ' Export chats you want to keep, then delete old ones to free space.' : ''
  return `Not saved: ${items}.${keep}${editor}${space}`
})

// Retry replays saves it can; one an open editor owns is retried by that editor's Save. When every
// failure is of that kind, Retry would do nothing, so it is not shown.
const retriable = computed(() => list.value.some(f => !f.editor))
const retrying = ref(false)
async function retryAll() {
  retrying.value = true
  try {
    for (const f of list.value) if (!f.editor) await f.retry()
  } finally {
    retrying.value = false
    emit('retried')
  }
}
</script>

<template>
  <div v-if="list.length" class="px-3 pt-2 shrink-0" role="alert" data-save-failures>
    <UAlert
      color="error"
      variant="subtle"
      icon="i-lucide-hard-drive"
      :title="title"
      :description="description"
      :actions="[
        ...(retriable ? [{ label: retrying ? 'Retrying…' : 'Retry', loading: retrying, color: 'error' as const, variant: 'solid' as const, size: 'xs' as const, onClick: retryAll }] : []),
        ...(thisChat ? [{ label: 'Export this chat', color: 'error' as const, variant: 'outline' as const, size: 'xs' as const, onClick: () => emit('export') }] : [])
      ]"
    />
  </div>
</template>
