<script setup lang="ts">
import { computed, nextTick, onMounted, ref, shallowRef, watch } from 'vue'
import type { UIMessage } from 'ai'
import ChatView from './components/ChatView.vue'
import SettingsPanel from './components/SettingsPanel.vue'
import ChatRow from './components/ChatRow.vue'
import { loadSettings, loaded, settings } from './lib/settings'
import { branchChat, chatToJson, chatToMarkdown, deleteChat, fileName, lastOpen, listChats, loadChat, LockedChat, saveDraft, storedMessageIds, pinChat, pinWhenSaved, rememberOpen, renameChat, titleFrom, type ChatSummary } from './lib/history'
import { failures, forget, track, unsavedChats, unsavedDrafts } from './lib/saves'
import SaveFailures from './components/SaveFailures.vue'
import { currentSecrets, scrub, scrubText } from './lib/redact'
import { loadVault } from './lib/vault'
import { chatsSealed, chatsSealedNow, lockState, refreshLock } from './lib/unlock'
import UnlockForm from './components/UnlockForm.vue'
import { retryUnsaved } from './lib/saves'

const toast = useToast()
const view = ref<'chat' | 'settings'>('chat')
// Settings opens on its index, or on Providers when there is no provider yet (first run).
const settingsStart = ref<'index' | 'providers'>('index')
const chatId = ref<string>(crypto.randomUUID())
const temporary = ref(false)
const initial = shallowRef<UIMessage[]>([])
const chats = ref<ChatSummary[]>([])
const historyOpen = ref(false)
const ready = ref(false)
// The open chat is sealed and history is locked: its messages are not loaded or shown, and the
// chat view (prompt, export, branch) is replaced by the unlock screen until it opens.
const lockedChat = ref<string | null>(null)
// Saves refused while locked, waiting in memory for the unlock.
const waiting = computed(() => [...failures.values()].some(f => f.locked))

// Chats whose save is failing are listed too, from memory, so you can still get back to them.
// While sealed history is locked, those are listed as Locked chat too: their titles are not shown.
const refreshHistory = async () => {
  const stored = await listChats()
  const hidden = lockState.value === 'locked' && await chatsSealed()
  const extra = [...unsavedChats.entries()]
    .filter(([id, messages]) => messages.length && !stored.some(c => c.id === id))
    .map(([id, messages]) => hidden
      ? { id, title: 'Locked chat', locked: true, updatedAt: Date.now(), unsaved: true }
      : { id, title: titleFrom(messages), updatedAt: Date.now(), unsaved: true })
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
  if (last) await show(last)
  else remember(chatId.value)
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
  lockedChat.value = null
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

// Show a chat, or its locked screen in place of it. Any other read error is passed on, as before.
async function show(id: string) {
  // While sealed history is locked, nothing of it is shown, not even a copy still in memory.
  if (lockState.value === 'locked' && await chatsSealed()) {
    initial.value = []
    lockedChat.value = id
    chatId.value = id
    temporary.value = false
    return
  }
  try {
    initial.value = await load(id)
    lockedChat.value = null
  } catch (e) {
    if (!(e instanceof LockedChat)) throw e
    initial.value = []
    lockedChat.value = id
  }
  // Set together, in the same tick: the chat view mounts once, as a saved chat with its draft.
  chatId.value = id
  temporary.value = false
}

// Locked in this or another panel while a sealed chat is open: close it to the locked screen. What
// was not saved yet stays in memory (unsavedChats) and is saved after unlock, never sent again.
watch(lockState, async (state, before) => {
  // Every saved-kind chat closes, saved or not: a new chat with only a draft is history too. What
  // was typed is kept in memory first (unsavedDrafts) and never written plain; its save is refused
  // while locked and written sealed after unlock. The view comes back with it, nothing sent.
  // Decided synchronously from the state this change came with: an await here could see a later
  // state (the passphrase removed elsewhere a moment later) and leave the typed text untracked.
  if (state === 'locked' && !temporary.value && chatsSealedNow.value) {
    const id = chatId.value, typed = chatView.value?.draft()
    if (typed) {
      unsavedDrafts.set(id, typed)
      // Refused now (locked), so it is listed and retried after unlock with the text in memory.
      track(`draft:${id}`, { kind: 'draft', label: 'Draft', chatId: id }, async () => {
        await saveDraft(id, unsavedDrafts.get(id) ?? typed)
        unsavedDrafts.delete(id)
      })
    }
    lockedChat.value = id
  }
  // Unlocked here or elsewhere, or the passphrase removed in another window: show the chat first,
  // so its view takes what was typed from memory, then write the saves refused meanwhile (plain
  // when protection is now off). Nothing is sent to a model.
  if (before === 'locked' && state !== 'locked') {
    if (lockedChat.value) await show(lockedChat.value).catch(() => {})
    await nextTick()
    await retryUnsaved()
  }
  await refreshHistory().catch(() => {})
})
async function onUnlocked() {
  // The lock state watcher above reopens the chat and writes what waited.
  await refreshLock()
  // Protection was removed in another window before this screen noticed: nothing to unlock.
  if (lockState.value !== 'locked' && lockedChat.value) await show(lockedChat.value).catch(() => {})
  await refreshHistory()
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
  await show(back)
  view.value = 'chat'
}

async function openChat(id: string) {
  await show(id)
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
const chatView = ref<{ messages: () => UIMessage[], count: number, draft: () => string } | null>(null)
const exportItems = computed(() => [[
  { label: 'Markdown (.md)', icon: 'i-lucide-file-text', onSelect: () => exportChat('md') },
  { label: 'JSON (.json)', icon: 'i-lucide-file-json', onSelect: () => exportChat('json') }
]])
// Exports are scrubbed of vault secrets like everything saved (redact.ts).
async function exportChat(format: 'md' | 'json') {
  if (lockedChat.value) return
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
  // The messages the chat had when deletion was asked, saved or still in memory. A retry is refused
  // when the conversation went on after the delete failed (a message it did not have): a stale
  // delete never removes newer work. Retrying a save that was already pending adds nothing new, so
  // a Retry of both still deletes, as asked.
  const messageIds = async () => new Set([...(await storedMessageIds(id)), ...(unsavedChats.get(id) ?? []).map(m => m.id)])
  const asked = await messageIds()
  await track(`delete:${id}`, { kind: 'chats', label: 'Deleting a chat' }, async () => {
    if ([...(await messageIds())].some(m => !asked.has(m))) {
      forget(`delete:${id}`)
      toast.add({ title: 'Not deleted', description: 'This chat has new messages since the delete failed. Delete it again if you still want to.', color: 'warning' })
      return
    }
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
    // A locked chat's title cannot be read or replaced until unlock.
    ...(c.locked ? [] : [{ label: 'Rename', icon: 'i-lucide-pencil', onSelect: () => startRename(c) }])
  ],
  [{ label: 'Delete', icon: 'i-lucide-trash-2', color: 'error' as const, onSelect: () => { deleting.value = c } }]
]

const current = computed(() => temporary.value ? undefined : chats.value.find(c => c.id === chatId.value))
const pinned = computed(() => chats.value.filter(c => c.pinned))
const recents = computed(() => chats.value.filter(c => !c.pinned))
const pinnedOpen = ref(true)
const hasMessages = computed(() => !lockedChat.value && (chatView.value?.count ?? 0) > 0)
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
        <div v-if="lockedChat" class="flex-1 flex flex-col justify-center items-center gap-3 px-4" data-locked-chat>
          <UIcon name="i-lucide-lock" class="size-6 text-muted" />
          <div class="space-y-1 text-center">
            <p class="text-sm text-highlighted">This chat is protected by your passphrase.</p>
            <p class="text-sm text-muted">Unlock to read and continue it.</p>
            <p v-if="waiting" class="text-xs text-muted" data-locked-waiting>Unsaved work is kept in this panel and saved when you unlock. Closing the panel loses it.</p>
          </div>
          <UnlockForm class="w-full max-w-72" @unlocked="onUnlocked" />
        </div>
        <ChatView v-else ref="chatView" :key="chatId" :chat-id="chatId" :initial-messages="initial" :temporary="temporary" @saved="onSaved" @branch="onBranch" />
      </div>
    </div>
  </UApp>
</template>
