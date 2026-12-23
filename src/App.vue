<script setup lang="ts">
import { nextTick, onMounted, ref, shallowRef } from 'vue'
import type { UIMessage } from 'ai'
import ChatView from './components/ChatView.vue'
import SettingsPanel from './components/SettingsPanel.vue'
import { loadSettings, loaded, settings } from './lib/settings'
import { deleteChat, lastOpen, listChats, loadChat, rememberOpen, renameChat, type ChatSummary } from './lib/history'

const view = ref<'chat' | 'settings'>('chat')
const chatId = ref<string>(crypto.randomUUID())
const temporary = ref(false)
const initial = shallowRef<UIMessage[]>([])
const chats = ref<ChatSummary[]>([])
const historyOpen = ref(false)
const ready = ref(false)

const refreshHistory = async () => { chats.value = await listChats() }

// Closing and reopening the panel comes back to the chat that was open.
onMounted(async () => {
  await loadSettings()
  await refreshHistory()
  const last = await lastOpen()
  if (last) {
    initial.value = await loadChat(last)
    chatId.value = last
  } else rememberOpen(chatId.value)
  ready.value = true
  if (!settings.value.providers.length) view.value = 'settings'
})

function newChat(asTemporary = false) {
  initial.value = []
  chatId.value = crypto.randomUUID()
  temporary.value = asTemporary
  view.value = 'chat'
  // A new normal chat is remembered at once, so a message typed in it comes back too.
  if (!asTemporary) rememberOpen(chatId.value)
}

// The incognito button. Going temporary starts an empty chat that is never saved; coming back
// returns to the normal chat you left, with its messages and what you had typed.
let leftChat: string | null = null
async function toggleTemporary() {
  if (!temporary.value) {
    leftChat = chatId.value
    newChat(true)
    return
  }
  const back = leftChat
  leftChat = null
  if (!back) return newChat()
  initial.value = await loadChat(back)
  chatId.value = back
  temporary.value = false
  view.value = 'chat'
}

async function openChat(id: string) {
  initial.value = await loadChat(id)
  chatId.value = id
  temporary.value = false
  historyOpen.value = false
  view.value = 'chat'
  rememberOpen(id)
}

// A chat is remembered as open once it has been saved (after its first reply).
async function onSaved() {
  await refreshHistory()
}

async function removeChat(id: string) {
  await deleteChat(id)
  await refreshHistory()
  if (id === chatId.value) newChat()
}

const renaming = ref<string | null>(null)
const renameText = ref('')
async function startRename(c: ChatSummary) {
  renaming.value = c.id
  renameText.value = c.title
  await nextTick()
  document.querySelector<HTMLInputElement>('input[data-rename-input]')?.select()
}
async function finishRename() {
  if (renaming.value) await renameChat(renaming.value, renameText.value)
  renaming.value = null
  await refreshHistory()
}

const when = (t: number) => new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(t)
const currentTitle = () => temporary.value ? 'Temporary chat' : chats.value.find(c => c.id === chatId.value)?.title ?? 'Chrome Agent'
</script>

<template>
  <UApp :toaster="{ position: 'top-center' }">
    <div v-if="loaded && ready" class="h-dvh flex flex-col bg-default">
      <SettingsPanel v-if="view === 'settings'" @close="view = 'chat'" />
      <!-- The chat stays mounted while Settings is open, so a reply keeps streaming and nothing is lost. -->
      <div v-show="view === 'chat'" class="flex flex-col flex-1 min-h-0">
        <header class="flex items-center gap-1 px-2 h-12 border-b border-default shrink-0">
          <USlideover v-model:open="historyOpen" side="left" title="Chats" :ui="{ content: 'max-w-72' }">
            <UTooltip text="Chat history">
              <UButton icon="i-lucide-history" color="neutral" variant="ghost" size="sm" aria-label="Chat history" @click="refreshHistory" />
            </UTooltip>
            <template #body>
              <UButton icon="i-lucide-square-pen" label="New chat" color="neutral" variant="ghost" block class="justify-start mb-2" @click="newChat(); historyOpen = false" />
              <p v-if="!chats.length" class="text-sm text-muted px-2">No saved chats yet.</p>
              <ul class="space-y-1" data-chat-list>
                <li v-for="c in chats" :key="c.id" class="group flex items-center gap-1 rounded-md hover:bg-elevated" :class="c.id === chatId && !temporary && 'bg-elevated'">
                  <form v-if="renaming === c.id" class="flex-1 px-1 py-1" @submit.prevent="finishRename">
                    <UInput v-model="renameText" size="sm" autofocus data-rename-input aria-label="Chat name" @blur="finishRename" @keydown.esc="renaming = null" />
                  </form>
                  <button v-else class="flex-1 min-w-0 text-left px-2 py-1.5" @click="openChat(c.id)">
                    <p class="text-sm truncate">{{ c.title }}</p>
                    <p class="text-xs text-muted truncate">{{ when(c.updatedAt) }}<template v-if="c.model"> · {{ c.model }}</template></p>
                  </button>
                  <template v-if="renaming !== c.id">
                    <UButton icon="i-lucide-pencil" color="neutral" variant="ghost" size="xs" class="opacity-0 group-hover:opacity-100 focus:opacity-100" :aria-label="`Rename ${c.title}`" @click="startRename(c)" />
                    <UButton icon="i-lucide-trash-2" color="neutral" variant="ghost" size="xs" class="opacity-0 group-hover:opacity-100 focus:opacity-100" :aria-label="`Delete ${c.title}`" @click="removeChat(c.id)" />
                  </template>
                </li>
              </ul>
            </template>
          </USlideover>
          <h1 class="font-semibold text-sm flex-1 truncate px-1" data-chat-title>{{ currentTitle() }}</h1>
          <UTooltip :text="temporary ? 'Leave temporary chat' : 'Temporary chat'">
            <UButton
              :icon="temporary ? 'i-lucide-hat-glasses' : 'i-lucide-glasses'"
              :color="temporary ? 'primary' : 'neutral'"
              :variant="temporary ? 'soft' : 'ghost'"
              size="sm"
              :aria-label="temporary ? 'Leave temporary chat' : 'Temporary chat'"
              :aria-pressed="temporary"
              @click="toggleTemporary"
            />
          </UTooltip>
          <UTooltip text="New chat">
            <UButton icon="i-lucide-square-pen" color="neutral" variant="ghost" size="sm" aria-label="New chat" @click="newChat()" />
          </UTooltip>
          <UTooltip text="Settings">
            <UButton icon="i-lucide-settings" color="neutral" variant="ghost" size="sm" aria-label="Settings" @click="view = 'settings'" />
          </UTooltip>
        </header>
        <ChatView :key="chatId" :chat-id="chatId" :initial-messages="initial" :temporary="temporary" @saved="onSaved" />
      </div>
    </div>
  </UApp>
</template>
