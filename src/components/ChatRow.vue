<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui'
import type { ChatSummary } from '../lib/history'

// One chat in the sidebar: open it, rename it in place, or use its "…" menu.
defineProps<{ chat: ChatSummary, active: boolean, renaming: boolean, actions: DropdownMenuItem[][] }>()
const renameText = defineModel<string>('renameText', { required: true })
defineEmits<{ open: [], finishRename: [], cancelRename: [] }>()

const when = (t: number) => new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(t)
</script>

<template>
  <form v-if="renaming" class="px-1 py-0.5" @submit.prevent="$emit('finishRename')">
    <UInput v-model="renameText" size="sm" autofocus data-rename-input aria-label="Chat name" @blur="$emit('finishRename')" @keydown.esc="$emit('cancelRename')" />
  </form>
  <div v-else class="group flex items-center rounded-md hover:bg-elevated" :class="active && 'bg-elevated'" :data-chat-row="chat.id">
    <button class="flex-1 min-w-0 text-left px-2 py-1.5" :title="`${chat.title} · ${when(chat.updatedAt)}`" @click="$emit('open')">
      <p class="text-sm truncate flex items-center gap-1" :class="chat.locked && 'text-muted'" :data-locked-row="chat.locked || undefined">
        <UIcon v-if="chat.locked" name="i-lucide-lock" class="size-3.5 shrink-0" />
        <span class="truncate">{{ chat.title }}</span>
      </p>
      <p v-if="chat.unsaved" class="text-xs text-error" data-unsaved>Not saved</p>
    </button>
    <UDropdownMenu :items="actions" :content="{ align: 'start', side: 'bottom' }">
      <UButton
        icon="i-lucide-ellipsis"
        color="neutral"
        variant="ghost"
        size="xs"
        class="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100"
        :aria-label="`Actions for ${chat.title}, ${when(chat.updatedAt)}`"
      />
    </UDropdownMenu>
  </div>
</template>
