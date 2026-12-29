<script setup lang="ts">
import { computed, nextTick, onMounted, ref, shallowRef } from 'vue'
import type { UIMessage } from 'ai'
import ChatView from './components/ChatView.vue'
import SettingsPanel from './components/SettingsPanel.vue'
import ChatRow from './components/ChatRow.vue'
import { loadSettings, loaded, settings } from './lib/settings'
import { branchChat, chatToJson, chatToMarkdown, deleteChat, fileName, lastOpen, listChats, loadChat, pinChat, pinWhenSaved, rememberOpen, renameChat, titleFrom, type ChatSummary } from './lib/history'
import { forget, track, unsavedChats, unsavedDrafts } from './lib/saves'
import SaveFailures from './components/SaveFailures.vue'
import { currentSecrets, scrub, scrubText } from './lib/redact'
import { loadVault } from './lib/vault'
import { refreshLock } from './lib/unlock'

const view = ref<'chat' | 'settings'>('chat')
// Settings opens on its index, or on Providers when there is no provider yet (first run).
const settingsStart = ref<'index' | 'providers'>('index')
const chatId = ref<string>(crypto.randomUUID())
const temporary = ref(false)
const initial = shallowRef<UIMessage[]>([])
const chats = ref<ChatSummary[]>([])
const historyOpen = ref(false)
const ready = ref(false)

// Chats whose save is failing are listed too, from memory, so you can still get back to them.
const refreshHistory = async () => {
  const stored = await listChats()
  const extra = [...unsavedChats.entries()]
    .filter(([id, messages]) => messages.length && !stored.some(c => c.id === id))
    .map(([id, messages]) => ({ id, title: titleFrom(messages), updatedAt: Date.now(), unsaved: true }))
  chats.value = [...extra, ...stored.map(c => unsavedChats.has(c.id) ? { ...c, unsaved: true } : c)]
}

// Closing and reopening the panel comes back to the chat that was open.
onMounted(async () => {
  // The lock state first: credentials read by loadSettings open with it.
  await refreshLock().catch(() => {})
  await loadSettings()
  // Names and kinds, for confirm cards; kept current from storage changes (vault.ts).
  await loadVault().catch(() => {})
  await refreshHistory()
  const last = await lastOpen()
  if (last) {
    initial.value = await load(last)
    chatId.value = last
  } else remember(chatId.value)
  ready.value = true
  if (!settings.value.providers.length) openSettings('providers')
})

// Settings lives at the foot of the sidebar. The drawer closes first; leaving Settings returns focus
// to the sidebar toggle in the chat header.
const sidebarToggle = ref<{ $el: HTMLElement } | null>(null)
function openSettings(start: 'index' | 'providers' = 'index') {
  historyOpen.value = false
  settingsStart.value = start
  view.value = 'settings'
}
async function closeSettings() {
  view.value = 'chat'
  await nextTick()
  sidebarToggle.value?.$el.focus()
}

function newChat(asTemporary = false, pinned = false) {
  initial.value = []
  chatId.value = crypto.randomUUID()
  temporary.value = asTemporary
  view.value = 'chat'
  historyOpen.value = false
  // A new normal chat is remembered at once, so a message typed in it comes back too.
  if (!asTemporary) remember(chatId.value)
  const id = chatId.value
  track('pending-pin', { kind: 'chats', label: 'Pin for the new chat' }, () => pinWhenSaved(pinned ? id : null))
}

// Which chat to reopen with the panel. Failing that only means the panel opens on another chat.
const remember = (id: string) => track('open-chat', { kind: 'chats', label: 'Open chat' }, () => rememberOpen(id))

// A chat whose save failed is still in memory: open that copy, not the older stored one.
const load = async (id: string) => unsavedChats.get(id) ?? await loadChat(id)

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
  initial.value = await load(back)
  chatId.value = back
  temporary.value = false
  view.value = 'chat'
}

async function openChat(id: string) {
  initial.value = await load(id)
  chatId.value = id
  temporary.value = false
  historyOpen.value = false
  view.value = 'chat'
  remember(id)
}

// Branch: open the new chat made from this one's messages. A temporary chat branches into a saved one.
async function onBranch(messages: UIMessage[], draft: string) {
  const from = current.value?.title ?? (temporary.value ? 'Temporary chat' : 'New chat')
  let id: string | undefined
  await track('branch', { kind: 'chats', label: `Branch of ${from}` }, async () => { id = await branchChat(messages, from, settings.value.model ?? undefined, draft) })
  if (!id) return
  await refreshHistory()
  await openChat(id)
}

// Export the open chat as a file. The chat view passes its live messages, so a temporary chat or
// one still being answered exports what is on screen.
const chatView = ref<{ messages: () => UIMessage[], count: number } | null>(null)
const exportItems = computed(() => [[
  { label: 'Markdown (.md)', icon: 'i-lucide-file-text', onSelect: () => exportChat('md') },
  { label: 'JSON (.json)', icon: 'i-lucide-file-json', onSelect: () => exportChat('json') }
]])
// Exports are scrubbed of vault secrets like everything saved (redact.ts).
async function exportChat(format: 'md' | 'json') {
  const secrets = await currentSecrets()
  const messages = scrub(chatView.value?.messages() ?? [], secrets)
  if (!messages.length) return
  const title = scrubText(temporary.value ? 'Temporary chat' : current.value?.title ?? 'Chat', secrets)
  const model = current.value?.model ?? settings.value.model ?? undefined
  const body = scrubText(format === 'md' ? chatToMarkdown(title, messages, model) : chatToJson(title, messages, model), secrets)
  const url = URL.createObjectURL(new Blob([body], { type: format === 'md' ? 'text/markdown' : 'application/json' }))
  const a = Object.assign(document.createElement('a'), { href: url, download: fileName(title, format) })
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

// A chat is remembered as open once it has been saved (after its first reply).
async function onSaved() {
  await refreshHistory()
}

// The cleanup is part of the tracked write, so a delete retried from the banner finishes the same way.
// Only once it is deleted: nothing of it is retried later, even a save that failed before. If the
// delete fails, its unsaved messages, draft and retries stay, and the chat stays open.
async function removeChat(id: string) {
  await track(`delete:${id}`, { kind: 'chats', label: 'Deleting a chat' }, async () => {
    await deleteChat(id)
    for (const k of [`chat:${id}`, `draft:${id}`]) forget(k)
    unsavedChats.delete(id)
    unsavedDrafts.delete(id)
    if (id === chatId.value) newChat()
  })
  await refreshHistory()
}

// Rename happens in place: in the sidebar row, or in the title at the top.
const renaming = ref<string | null>(null)
const renameText = ref('')
async function startRename(c: ChatSummary) {
  renaming.value = c.id
  renameText.value = c.title
  await nextTick()
  document.querySelector<HTMLInputElement>('input[data-rename-input]')?.select()
}
async function finishRename() {
  const id = renaming.value, text = renameText.value
  renaming.value = null
  if (id) await track(`rename:${id}`, { kind: 'chats', label: 'Rename' }, () => renameChat(id, text))
  await refreshHistory()
}
async function togglePin(c: ChatSummary) {
  await track(`pin:${c.id}`, { kind: 'chats', label: c.pinned ? 'Unpin' : 'Pin' }, () => pinChat(c.id, !c.pinned))
  await refreshHistory()
}

// Delete asks first: it cannot be undone.
const deleting = ref<ChatSummary | null>(null)
async function confirmDelete() {
  if (deleting.value) await removeChat(deleting.value.id)
  deleting.value = null
}

// The same actions in the title menu and in each sidebar row.
const actionsFor = (c: ChatSummary) => [
  [
    { label: c.pinned ? 'Unpin' : 'Pin', icon: c.pinned ? 'i-lucide-pin-off' : 'i-lucide-pin', onSelect: () => togglePin(c) },
    { label: 'Rename', icon: 'i-lucide-pencil', onSelect: () => startRename(c) }
  ],
  [{ label: 'Delete', icon: 'i-lucide-trash-2', color: 'error' as const, onSelect: () => { deleting.value = c } }]
]

const current = computed(() => temporary.value ? undefined : chats.value.find(c => c.id === chatId.value))
const pinned = computed(() => chats.value.filter(c => c.pinned))
const recents = computed(() => chats.value.filter(c => !c.pinned))
const pinnedOpen = ref(true)
const hasMessages = computed(() => (chatView.value?.count ?? 0) > 0)
const deleteOpen = computed({ get: () => !!deleting.value, set: v => { if (!v) deleting.value = null } })


</script>

<template>
  <UApp :toaster="{ position: 'top-center' }">
    <div v-if="loaded && ready" class="h-dvh flex flex-col bg-default">
      <SaveFailures :chat-id="temporary ? null : chatId" @export="exportChat('json')" @retried="refreshHistory" />
      <SettingsPanel v-if="view === 'settings'" :start="settingsStart" @close="closeSettings" />
      <!-- The chat stays mounted while Settings is open, so a reply keeps streaming and nothing is lost. -->
      <div v-show="view === 'chat'" class="flex flex-col flex-1 min-h-0">
        <header class="flex items-center gap-1 px-2 h-12 border-b border-default shrink-0">
          <UTooltip text="New chat">
            <UButton icon="i-lucide-square-pen" color="neutral" variant="ghost" size="sm" aria-label="New chat" @click="newChat()" />
          </UTooltip>
          <UTooltip text="Toggle sidebar">
            <UButton ref="sidebarToggle" icon="i-lucide-panel-left" color="neutral" variant="ghost" size="sm" aria-label="Toggle sidebar" :aria-expanded="historyOpen" @click="refreshHistory(); historyOpen = !historyOpen" />
          </UTooltip>

          <!-- The open chat's title, and its actions. A new or temporary chat has none yet. -->
          <div class="flex-1 min-w-0 flex justify-center">
            <form v-if="current && renaming === current.id && !historyOpen" class="w-full max-w-56" @submit.prevent="finishRename">
              <UInput v-model="renameText" size="sm" autofocus data-rename-input aria-label="Chat name" @blur="finishRename" @keydown.esc="renaming = null" />
            </form>
            <UDropdownMenu v-else-if="current" :items="actionsFor(current)" :content="{ align: 'center' }">
              <UButton
                :label="current.title"
                :trailing-icon="current.pinned ? undefined : 'i-lucide-chevron-down'"
                :icon="current.pinned ? 'i-lucide-pin' : undefined"
                color="neutral"
                variant="ghost"
                size="sm"
                class="max-w-full"
                :ui="{ label: 'truncate' }"
                data-chat-title
                aria-label="Chat actions"
              />
            </UDropdownMenu>
            <span v-else class="text-sm text-muted truncate" data-chat-title>{{ temporary ? 'Temporary chat' : 'New chat' }}</span>
          </div>

          <UTooltip :text="temporary ? 'Leave temporary chat' : 'Temporary chat'">
            <UButton
              icon="i-lucide-hat-glasses"
              :color="temporary ? 'primary' : 'neutral'"
              :variant="temporary ? 'soft' : 'ghost'"
              size="sm"
              :aria-label="temporary ? 'Leave temporary chat' : 'Temporary chat'"
              :aria-pressed="temporary"
              @click="toggleTemporary"
            />
          </UTooltip>
          <UDropdownMenu :items="exportItems" :content="{ align: 'end' }">
            <UTooltip text="Export chat">
              <UButton icon="i-lucide-download" color="neutral" variant="ghost" size="sm" aria-label="Export chat" :disabled="!hasMessages" />
            </UTooltip>
          </UDropdownMenu>
        </header>

        <USlideover v-model:open="historyOpen" side="left" :ui="{ content: 'max-w-72', header: 'hidden', body: 'p-2 sm:p-2', footer: 'p-2 sm:px-2' }" title="Chats" description="Pinned and recent chats">
          <template #body>
            <div class="flex items-center gap-1 mb-2">
              <UButton icon="i-lucide-square-pen" label="New chat" color="neutral" variant="ghost" class="flex-1 justify-start" @click="newChat()" />
              <UTooltip text="Toggle sidebar">
                <UButton icon="i-lucide-panel-left" color="neutral" variant="ghost" size="sm" aria-label="Close sidebar" @click="historyOpen = false" />
              </UTooltip>
            </div>

            <section class="mb-3" data-pinned>
              <div class="group/head flex items-center justify-between px-2 h-8">
                <button class="flex items-center gap-1 text-xs font-medium text-muted" :aria-expanded="pinnedOpen" @click="pinnedOpen = !pinnedOpen">
                  Pinned <UIcon :name="pinnedOpen ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'" class="size-3.5" />
                </button>
                <UTooltip text="New chat in Pinned">
                  <UButton icon="i-lucide-square-pen" color="neutral" variant="ghost" size="xs" aria-label="New chat in Pinned" @click="newChat(false, true)" />
                </UTooltip>
              </div>
              <template v-if="pinnedOpen">
                <p v-if="!pinned.length" class="text-xs text-dimmed px-2 py-1">Pin a chat to keep it here.</p>
                <ul class="space-y-0.5" data-chat-list="pinned">
                  <li v-for="c in pinned" :key="c.id">
                  <ChatRow
                    :chat="c"
                    :active="c.id === chatId && !temporary"
                    :renaming="renaming === c.id"
                    v-model:rename-text="renameText"
                    :actions="actionsFor(c)"
                    @open="openChat(c.id)"
                    @finish-rename="finishRename"
                    @cancel-rename="renaming = null"
                  />
                </li>
                </ul>
              </template>
            </section>

            <section data-recents>
              <p class="text-xs font-medium text-muted px-2 h-8 flex items-center">Recents</p>
              <p v-if="!recents.length" class="text-xs text-dimmed px-2 py-1">No saved chats yet.</p>
              <ul class="space-y-0.5" data-chat-list>
                <li v-for="c in recents" :key="c.id">
                  <ChatRow
                    :chat="c"
                    :active="c.id === chatId && !temporary"
                    :renaming="renaming === c.id"
                    v-model:rename-text="renameText"
                    :actions="actionsFor(c)"
                    @open="openChat(c.id)"
                    @finish-rename="finishRename"
                    @cancel-rename="renaming = null"
                  />
                </li>
              </ul>
            </section>
          </template>
          <!-- Fixed below the list, so it stays in reach however long the history is. -->
          <template #footer>
            <UButton icon="i-lucide-settings" label="Settings" color="neutral" variant="ghost" class="w-full justify-start" data-sidebar-settings @click="openSettings()" />
          </template>
        </USlideover>

        <UModal v-model:open="deleteOpen" title="Delete chat?" :description="deleting ? `“${deleting.title}” will be deleted. This cannot be undone.` : ''">
          <template #footer>
            <div class="flex justify-end gap-2 w-full">
              <UButton label="Cancel" color="neutral" variant="outline" @click="deleting = null" />
              <UButton label="Delete" color="error" data-confirm-delete @click="confirmDelete" />
            </div>
          </template>
        </UModal>
        <ChatView ref="chatView" :key="chatId" :chat-id="chatId" :initial-messages="initial" :temporary="temporary" @saved="onSaved" @branch="onBranch" />
      </div>
    </div>
  </UApp>
</template>
