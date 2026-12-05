<script setup lang="ts">
import { onMounted, ref, shallowRef } from 'vue'
import type { UIMessage } from 'ai'
import ChatView from './components/ChatView.vue'
import SettingsPanel from './components/SettingsPanel.vue'
import { loadSettings, loaded, settings } from './lib/settings'
import { deleteChat, listChats, loadChat, type ChatSummary } from './lib/history'

const view = ref<'chat' | 'settings'>('chat')
const chatId = ref<string>(crypto.randomUUID())
const initial = shallowRef<UIMessage[]>([])
const chats = ref<ChatSummary[]>([])
const historyOpen = ref(false)

const refreshHistory = async () => { chats.value = await listChats() }

onMounted(async () => {
  await loadSettings()
  await refreshHistory()
  if (!settings.value.providers.length) view.value = 'settings'
})

function newChat() {
  initial.value = []
  chatId.value = crypto.randomUUID()
  view.value = 'chat'
}

async function openChat(id: string) {
  initial.value = await loadChat(id)
  chatId.value = id
  historyOpen.value = false
  view.value = 'chat'
}

async function removeChat(id: string) {
  await deleteChat(id)
  await refreshHistory()
  if (id === chatId.value) newChat()
}

const when = (t: number) => new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(t)
</script>

<template>
  <UApp :toaster="{ position: 'top-center' }">
    <div v-if="loaded" class="h-dvh flex flex-col bg-default">
      <SettingsPanel v-if="view === 'settings'" @close="view = 'chat'" />
      <template v-else>
        <header class="flex items-center gap-1 px-2 h-12 border-b border-default shrink-0">
          <USlideover v-model:open="historyOpen" side="left" title="Chats" :ui="{ content: 'max-w-72' }">
            <UTooltip text="Chat history">
              <UButton icon="i-lucide-history" color="neutral" variant="ghost" size="sm" aria-label="Chat history" @click="refreshHistory" />
            </UTooltip>
            <template #body>
              <p v-if="!chats.length" class="text-sm text-muted">No saved chats yet.</p>
              <ul class="space-y-1">
                <li v-for="c in chats" :key="c.id" class="group flex items-center gap-1 rounded-md hover:bg-elevated" :class="c.id === chatId && 'bg-elevated'">
                  <button class="flex-1 min-w-0 text-left px-2 py-1.5" @click="openChat(c.id)">
                    <p class="text-sm truncate">{{ c.title }}</p>
                    <p class="text-xs text-muted truncate">{{ when(c.updatedAt) }}<template v-if="c.model"> · {{ c.model }}</template></p>
                  </button>
                  <UButton icon="i-lucide-trash-2" color="neutral" variant="ghost" size="xs" class="opacity-0 group-hover:opacity-100" aria-label="Delete chat" @click="removeChat(c.id)" />
                </li>
              </ul>
            </template>
          </USlideover>
          <h1 class="font-semibold text-sm flex-1 truncate px-1">Chrome Agent</h1>
          <UTooltip text="New chat">
            <UButton icon="i-lucide-square-pen" color="neutral" variant="ghost" size="sm" aria-label="New chat" @click="newChat" />
          </UTooltip>
          <UTooltip text="Settings">
            <UButton icon="i-lucide-settings" color="neutral" variant="ghost" size="sm" aria-label="Settings" @click="view = 'settings'" />
          </UTooltip>
        </header>
        <ChatView :key="chatId" :chat-id="chatId" :initial-messages="initial" @saved="refreshHistory" />
      </template>
    </div>
  </UApp>
</template>
