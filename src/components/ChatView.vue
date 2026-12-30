<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef, useTemplateRef, watch } from 'vue'
import { Chat } from '@ai-sdk/vue'
import { getToolName, isReasoningUIPart, isTextUIPart, isToolUIPart, lastAssistantMessageIsCompleteWithApprovalResponses, type UIMessage } from 'ai'
import { isPartStreaming, isToolStreaming } from '@nuxt/ui/utils/ai'
import { createTransport } from '../lib/agent'
import { describeTarget, parsePlaceholders, typingRefusal, validateAction, type InputAction } from '../lib/input'
import { allow, mcpToolKey, pageToolKey } from '../lib/permissions'
import { keys, settings, usableKey } from '../lib/settings'
import type { TabInfo } from '../lib/tabs'
import { loadDraft, saveChat, saveDraft } from '../lib/history'
import { track, unsavedChats, unsavedDrafts } from '../lib/saves'
import { exactUrl, knownSecrets, scrub, scrubText, version as secretsVersion } from '../lib/redact'
import { entries as vaultEntries } from '../lib/vault'
import TabPicker from './TabPicker.vue'
import ModelPicker from './ModelPicker.vue'
import PermissionPicker from './PermissionPicker.vue'
import ChatMarkdown from './ChatMarkdown.vue'
import UnlockForm from './UnlockForm.vue'
import { chatsSealedNow, lockState } from '../lib/unlock'

// A temporary chat is never saved: it is gone when you start another chat or close the panel.
const props = defineProps<{ chatId: string, initialMessages: UIMessage[], temporary?: boolean }>()
const emit = defineEmits<{ saved: [], branch: [messages: UIMessage[], draft: string] }>()


const input = ref('')
// A normal chat keeps what you typed: restored when the chat opens, saved as you type. A draft whose
// save failed is still in memory and wins over the stored one.
// Text put back into the prompt is not an edit: it is not saved again, so a panel that opens a chat
// never writes an older copy of its draft over a newer one saved in another panel.
let restored: string | null = null
if (!props.temporary) {
  const unsaved = unsavedDrafts.get(props.chatId)
  if (unsaved !== undefined) input.value = unsaved
  // A locked draft stays where it is (the chat itself shows locked; see App.vue).
  else loadDraft(props.chatId).then(text => { if (!input.value && text) { restored = text; input.value = text } }, () => {})
}
// The prompt sizes itself by measuring its text. Measured while hidden (behind Settings) or while the
// panel is still opening, it has no width, so one line reads as many and the box sticks at its
// tallest. Measure again whenever its width changes: shown again, panel opened or resized.
const prompt = useTemplateRef<{ textareaRef: HTMLTextAreaElement | null }>('prompt')
const MAX_ROWS = 10
function fitPrompt() {
  const el = prompt.value?.textareaRef
  if (!el || !el.clientWidth) return
  el.rows = 1
  const styles = getComputedStyle(el)
  const line = Number.parseFloat(styles.lineHeight) || 20
  const padding = Number.parseFloat(styles.paddingTop) + Number.parseFloat(styles.paddingBottom)
  el.rows = Math.max(1, Math.min(MAX_ROWS, Math.round((el.scrollHeight - padding) / line)))
}
let width = 0
const resized = new ResizeObserver(([entry]) => {
  const w = Math.round(entry?.contentRect.width ?? 0)
  if (w && w !== width) fitPrompt()
  width = w
})
onMounted(() => { const el = prompt.value?.textareaRef; if (el) resized.observe(el) })
onUnmounted(() => resized.disconnect())
let draftTimer: ReturnType<typeof setTimeout> | undefined
// Bound to this chat's id when typed, so a save that fires late never lands on another chat.
function persistDraft(id: string, text: string) {
  unsavedDrafts.set(id, text)
  return track(`draft:${id}`, { kind: 'draft', label: 'Draft', chatId: id }, async () => {
    await saveDraft(id, unsavedDrafts.get(id) ?? text)
    unsavedDrafts.delete(id)
  })
}
let pendingDraft: (() => void) | null = null
watch(input, text => {
  if (props.temporary) return
  if (restored !== null && text === restored) { restored = null; return }
  restored = null
  clearTimeout(draftTimer)
  const id = props.chatId
  pendingDraft = () => { pendingDraft = null; persistDraft(id, text) }
  draftTimer = setTimeout(() => pendingDraft?.(), 250)
})
// Switching chats or closing Settings unmounts nothing else, but a chat switch does: write the draft now.
onUnmounted(() => { clearTimeout(draftTimer); pendingDraft?.() })
const attached = ref<TabInfo[]>([])

const provider = computed(() => settings.value.providers.find(p => p.id === settings.value.providerId))
const ready = computed(() => !!provider.value && !!settings.value.model)

// The attached tabs for the message being sent. Cleared after each send, like a mention.
let sending: TabInfo[] = []

// One Chat per conversation; the transport reads the current provider/model on every send.
const chat = shallowRef<Chat<UIMessage>>()
function makeChat() {
  chat.value = new Chat({
    id: props.chatId,
    messages: unsavedChats.get(props.chatId) ?? props.initialMessages,
    // A fresh transport per send, so a model or provider switch applies to the next message.
    transport: {
      sendMessages: opts => createTransport(() => ({
        provider: provider.value!,
        apiKey: usableKey(provider.value!.id),
        model: settings.value.model!,
        systemPrompt: settings.value.systemPrompt,
        attachedTabs: () => sending
      })).sendMessages(opts as never),
      reconnectToStream: async () => null
    },
    // After the user answers a page-action confirmation, continue the same reply.
    sendAutomaticallyWhen: lastAssistantMessageIsCompleteWithApprovalResponses,
    onFinish: async () => {
      if (props.temporary) return
      await persist()
    }
  })
}
makeChat()
watch(() => props.chatId, makeChat)

// Save as soon as the SDK has the user's message in its state, not when send() is called: the SDK
// first awaits file preparation (send) or clearing its queue (edit and resend), so the messages are
// not updated yet when sendMessage() returns. Watching the user messages catches the new question and
// an edited replacement the moment they land, without waiting for the reply, and without saving on
// every streamed token. The reply is saved again when it finishes (onFinish).
const textOf = (m: UIMessage) => m.parts.filter(isTextUIPart).map(p => p.text).join('\n\n')
const userTurns = computed(() => chat.value!.messages.filter(m => m.role === 'user').map(m => `${m.id}\u0000${textOf(m)}`).join('\u0001'))
watch(userTurns, (now, before) => {
  if (props.temporary || now === before || !now) return
  persist()
})

// A failed write (storage full, disk full) must not lose the chat. Its messages stay in memory, so
// switching chats or opening Settings keeps them, and the app shows the failure with Retry; the
// latest messages are what a retry writes. Temporary chats never get here.
async function persist() {
  const id = props.chatId
  const model = settings.value.model ?? undefined
  unsavedChats.set(id, [...chat.value!.messages])
  const ok = await track(`chat:${id}`, { kind: 'chat', label: 'Chat', chatId: id }, async () => {
    const messages = unsavedChats.get(id)
    if (!messages) return
    await saveChat(id, messages, model)
    if (unsavedChats.get(id) === messages) unsavedChats.delete(id)
  })
  if (ok) emit('saved')
}

// Locked while a reply streams and chat history is sealed: stop it here. What arrived so far is
// kept in memory and its save is refused, then written sealed after unlock (App.vue). Nothing is
// sent again. The view is replaced by the locked screen.
watch(lockState, async state => {
  if (state !== 'locked' || props.temporary || !chat.value!.messages.length || !chatsSealedNow.value) return
  if (chat.value!.status === 'streaming' || chat.value!.status === 'submitted') await chat.value!.stop()
  await persist()
})

// For the header's export button: the messages on screen, and how many there are.
// The scroll-to-end button shows when you are more than 100px from the end, like the library's.
const scroller = useTemplateRef<HTMLElement>('scroller')
const awayFromEnd = ref(false)
function checkScroll() {
  const el = scroller.value
  awayFromEnd.value = !!el && el.scrollHeight - (el.scrollTop + el.clientHeight) >= 100
}
const scrollToEnd = () => scroller.value?.scrollTo({ top: scroller.value.scrollHeight, behavior: 'smooth' })
// The list grows as replies stream in, and the box above it changes the room it has.
const contentResized = new ResizeObserver(() => checkScroll())
watch(scroller, (el, old) => {
  if (old) contentResized.disconnect()
  if (el) { contentResized.observe(el); if (el.firstElementChild) contentResized.observe(el.firstElementChild); checkScroll() }
})
onUnmounted(() => contentResized.disconnect())

const count = computed(() => chat.value!.messages.length)
defineExpose({
  messages: () => JSON.parse(JSON.stringify(chat.value!.messages)) as UIMessage[],
  count,
  // Typed here and not saved yet (the locked screen keeps it in memory before this view closes).
  // Text restored from storage, or already saved, is not: replaying it could overwrite a newer
  // draft another panel saved.
  draft: () => pendingDraft ? input.value : ''
})

const status = computed(() => chat.value!.status)
// What is shown, copied, edited and branched is scrubbed of vault secrets: one pasted into the chat by
// mistake, or repeated by the model from a page, is never on screen. Tool results already are at the
// source and saved chats are on write; this covers the live view too.
const messages = computed(() => { void secretsVersion.value; return scrub(chat.value!.messages, knownSecrets()) })
const error = computed(() => chat.value!.error)
// Stopped because a key is locked: unlock here. The message is not sent again by itself; what was
// typed stays in the prompt and the user sends when ready.
const lockedError = computed(() => !!error.value && lockState.value === 'locked' && /protected by your passphrase/.test(error.value.message))

function send(raw = input.value) {
  // A secret pasted into the prompt never enters the conversation, so neither the model nor the chat
  // state ever holds it.
  const text = scrubText(raw, knownSecrets())
  if (!text.trim() || !ready.value) return
  sending = [...attached.value]
  const tabs = sending.map(({ id, title, url, favIconUrl }) => ({ id, title, url, favIconUrl }))
  // Saved as soon as the question is in the chat (see userTurns), before the reply finishes.
  chat.value!.sendMessage({ text: text.trim(), metadata: tabs.length ? { tabs } : undefined })
  input.value = ''
  attached.value = []
}

const attachedOf = (m: UIMessage) => ((m.metadata as { tabs?: TabInfo[] } | undefined)?.tabs ?? [])

const SUGGESTIONS = [
  { label: 'Summarize this page', icon: 'i-lucide-file-text' },
  { label: 'What tabs do I have open?', icon: 'i-lucide-layers' },
  { label: 'What stands out on this page visually?', icon: 'i-lucide-scan-eye' }
]

const TOOL_LABELS: Record<string, [string, string]> = {
  list_tabs: ['Listed open tabs', 'i-lucide-layers'],
  read_tab: ['Read page', 'i-lucide-file-text'],
  screenshot_tab: ['Took screenshot', 'i-lucide-camera'],
  page_tools: ['Checked page actions', 'i-lucide-list-checks'],
  call_page_tool: ['Ran page action', 'i-lucide-zap'],
  mcp_tools: ['Checked MCP tools', 'i-lucide-plug'],
  call_mcp_tool: ['Called MCP tool', 'i-lucide-plug-zap'],
  act_in_tab: ['Acted on page', 'i-lucide-mouse-pointer-click'],
  vault_keys: ['Checked vault names', 'i-lucide-key-round']
}

type ToolPart = Parameters<typeof getToolName>[0]

function toolLabel(part: ToolPart) {
  const name = getToolName(part)
  let [label, icon] = TOOL_LABELS[name] ?? [name, 'i-lucide-wrench']
  const output = 'output' in part ? part.output as { title?: string } | undefined : undefined
  const input = 'input' in part ? part.input as { tabId?: number, name?: string } | undefined : undefined
  if (name === 'call_page_tool') {
    if (part.state === 'approval-requested') label = 'Asks to run page action'
    if (part.state === 'output-denied') [label, icon] = ['Declined page action', 'i-lucide-ban']
    return { label, icon, suffix: input?.name }
  }
  if (name === 'act_in_tab') {
    const a = input as Partial<InputAction> | undefined
    const verb = a?.action === 'type' ? 'Typed' : a?.action === 'press' ? 'Pressed a key' : 'Clicked'
    if (part.state === 'approval-requested') label = 'Asks to act on page'
    else if (part.state === 'output-denied') [label, icon] = ['Declined page input', 'i-lucide-ban']
    else label = verb
    return { label, icon, suffix: (output as { tab?: { title?: string } } | undefined)?.tab?.title }
  }
  if (name === 'call_mcp_tool') {
    if (part.state === 'approval-requested') label = 'Asks to call MCP tool'
    if (part.state === 'output-denied') [label, icon] = ['Declined MCP tool', 'i-lucide-ban']
    return { label, icon, suffix: input?.name ? `${(input as { server?: string }).server} · ${input.name}` : undefined }
  }
  // A refused or failed tool says so, instead of its success label ("Took screenshot").
  if (part.state === 'output-error') {
    if (name === 'screenshot_tab') [label, icon] = ['Screenshot not taken', 'i-lucide-camera-off']
    else label = `${label} failed`
  }
  const suffix = output?.title ?? (input?.tabId ? `tab ${input.tabId}` : undefined)
  return { label, icon, suffix }
}

// Page actions change things on a site, so each one waits for the user here.
const tabTitles = ref<Record<number, string>>({})
function pendingAction(part: ToolPart) {
  if (getToolName(part) !== 'call_page_tool' || part.state !== 'approval-requested') return null
  const input = (part.input ?? {}) as { tabId?: number, url?: string, name?: string, frame?: string, input?: unknown }
  const tabId = input.tabId
  if (tabId !== undefined && !(tabId in tabTitles.value)) {
    tabTitles.value[tabId] = `tab ${tabId}`
    chrome.tabs.get(tabId).then(t => { tabTitles.value[tabId] = t.title || t.url || `tab ${tabId}` }).catch(() => {})
  }
  return {
    id: part.approval.id,
    why: part.approval.requestReason,
    name: input.name ?? '?',
    tab: tabId !== undefined ? tabTitles.value[tabId] : 'unknown tab',
    url: input.url ?? '',
    frame: input.frame && input.frame !== 'top' ? `iframe ${input.frame}` : '',
    // Granted for the exact site; the card shows only what the model was given.
    key: pageToolKey(exactUrl(input.url ?? ''), input.name ?? ''),
    site: (() => { try { return new URL(exactUrl(input.url ?? '')).host } catch { return 'this site' } })(),
    args: JSON.stringify(input.input ?? {}, null, 2)
  }
}
// Clicking, typing and key presses wait for Run. The card names the element as the page describes it
// (looked up once per request), not as the model does.
const targets = ref<Record<string, { name: string, tag: string, type?: string, blocked?: string, password?: boolean, plain?: boolean } | null | 'loading'>>({})
function pendingInput(part: ToolPart) {
  if (getToolName(part) !== 'act_in_tab' || part.state !== 'approval-requested') return null
  const input = (part.input ?? {}) as Partial<InputAction>
  const id = part.approval.id
  if (!(id in targets.value)) {
    targets.value[id] = 'loading'
    // Pages like chat apps rebuild an element right after a send, so a miss is retried for a few
    // seconds while the card is open before it says the element is gone.
    const look = (tries: number) => {
      if (input.tabId === undefined || input.ref === undefined) { targets.value[id] = null; return }
      describeTarget(input.tabId, input.ref).catch(() => null).then(t => {
        if (t || tries <= 0 || !(id in targets.value)) { targets.value[id] = t; return }
        setTimeout(() => look(tries - 1), 700)
      })
    }
    look(5)
  }
  const tabId = input.tabId
  if (tabId !== undefined && !(tabId in tabTitles.value)) {
    tabTitles.value[tabId] = `tab ${tabId}`
    const title = (tries: number) => chrome.tabs.get(tabId)
      .then(t => { if (t.title || t.url) tabTitles.value[tabId] = t.title || t.url!; else throw new Error('no title yet') })
      .catch(() => { if (tries > 0) setTimeout(() => title(tries - 1), 700) })
    title(5)
  }
  const target = targets.value[id]
  const element = target === 'loading' ? 'element…' : target ? `${target.name || target.tag}` : `element ${input.ref} (no longer on the page)`
  const verb = input.action === 'type' ? 'Type into' : input.action === 'press' ? `Press ${input.key === ' ' ? 'Space' : input.key} in` : 'Click'
  // The same rule as Auto and as the action itself (input.ts): Run is disabled for what would be refused.
  const placeholders = input.action === 'type' ? parsePlaceholders(input.text ?? '') : null
  const vault = placeholders && typeof placeholders !== 'string' ? [...(placeholders.secret ? [placeholders.secret] : []), ...placeholders.env] : []
  // Each placeholder must name an entry of the right kind, now; checked again when it runs. Names
  // and kinds only: no value is read for the card.
  const entryProblem = placeholders && typeof placeholders !== 'string' ? (() => {
    for (const name of vault) {
      const matches = vaultEntries.value.filter(x => x.name === name)
      if (matches.length > 1) return `There are two vault entries named ${name}. Rename or remove one in Settings → Vault.`
      const e = matches[0]
      if (!e) return `There is no vault entry named ${name}. Add it in Settings → Vault, or decline.`
      if (name === placeholders.secret && e.kind !== 'secret') return `${name} is an Env entry: it is typed as {{env:${name}}}.`
      if (name !== placeholders.secret && e.kind !== 'env') return `${name} is a Secret: it must be typed alone as {{vault:${name}}}.`
    }
    return null
  })() : null
  const blocked = (target && target !== 'loading' && input.action === 'type' ? typingRefusal(target, input.text ?? '') : null) ?? entryProblem
  return {
    id, verb, element, blocked, why: part.approval.requestReason,
    kind: target && target !== 'loading' ? [target.tag, target.type].filter(Boolean).join(' ') : '',
    tab: tabId !== undefined ? tabTitles.value[tabId] : 'unknown tab',
    url: input.url ?? '',
    // The placeholder as the model wrote it: the card never shows a vault value.
    text: input.action === 'type' ? input.text ?? '' : null,
    vault,
    password: target && target !== 'loading' ? !!target.password : false,
    submit: input.action === 'type' && input.submit,
    invalid: validateAction(input)
  }
}

// MCP tools that are not read-only change things in that service: each waits for the user too.
function pendingMcpCall(part: ToolPart) {
  if (getToolName(part) !== 'call_mcp_tool' || part.state !== 'approval-requested') return null
  const input = (part.input ?? {}) as { server?: string, name?: string, input?: unknown }
  const server = settings.value.mcpServers.find(s => s.name === input.server)
  return { id: part.approval.id, why: part.approval.requestReason, name: input.name ?? '?', server: input.server ?? '?', url: server?.url ?? '', key: server ? mcpToolKey(server.url, input.name ?? '') : '', args: JSON.stringify(input.input ?? {}, null, 2) }
}
const answer = (id: string, approved: boolean) =>
  chat.value!.addToolApprovalResponse({ id, approved, reason: approved ? undefined : 'The user declined this action.' })

// "Always allow": remember this tool here, then run this call.
async function alwaysAllow(id: string, key: string) {
  // Remembered before this call continues, so the next call already skips the card. Runs this call
  // either way; only remembering it for next time can fail.
  await track(`allow:${key}`, { kind: 'settings', label: 'Always allow' }, () => allow(key))
  answer(id, true)
}

// Copy shows "Copied" with a check for two seconds, so it is clear the copy happened.
const copiedId = ref<string | null>(null)
let copiedTimer: ReturnType<typeof setTimeout> | undefined
async function copy(m: UIMessage) {
  await navigator.clipboard.writeText(scrubText(textOf(m), knownSecrets()))
  copiedId.value = m.id
  clearTimeout(copiedTimer)
  copiedTimer = setTimeout(() => { copiedId.value = null }, 2000)
}

// Editing one of your messages and sending it replaces it, erases everything after it, and asks
// again as if it were sent for the first time. Its attached tabs stay attached.
const editingId = ref<string | null>(null)
const editText = ref('')
const busy = computed(() => status.value === 'submitted' || status.value === 'streaming')
function startEdit(m: UIMessage) {
  editingId.value = m.id
  editText.value = scrubText(textOf(m), knownSecrets())
}
async function saveEdit(m: UIMessage) {
  const text = scrubText(editText.value, knownSecrets()).trim()
  if (!text || !ready.value) return
  editingId.value = null
  sending = attachedOf(m)
  const tabs = sending.map(({ id, title, url, favIconUrl }) => ({ id, title, url, favIconUrl }))
  // The replacement is saved as soon as it is in the chat (see userTurns), before the reply.
  await chat.value!.sendMessage({ text, messageId: m.id, metadata: tabs.length ? { tabs } : undefined })
}

// Branch: a new chat with this one's messages. From a response, up to and including it; from one of
// your messages, everything before it, with that message ready in the prompt to change and send.
function branch(m: UIMessage) {
  const at = messages.value.findIndex(x => x.id === m.id)
  const plain = scrub(JSON.parse(JSON.stringify(messages.value)) as UIMessage[], knownSecrets())
  if (m.role === 'user') emit('branch', plain.slice(0, at), scrubText(textOf(m), knownSecrets()))
  else emit('branch', plain.slice(0, at + 1), '')
}

// Retry the response: ask again from the message before it.
const retry = (m: UIMessage) => chat.value!.regenerate({ messageId: m.id })


</script>

<template>
  <div class="flex flex-col flex-1 min-h-0" :data-chat-status="status" :data-chat-id="temporary ? undefined : chatId">
    <div v-if="!messages.length" class="flex-1 flex flex-col justify-center gap-4 px-4">
      <div v-if="temporary" class="space-y-1 text-center" data-temporary-chat>
        <h2 class="text-lg font-semibold">Temporary chat</h2>
        <p class="text-sm text-muted">This chat won't appear in your history, and it is gone when you close the panel or start another chat.</p>
      </div>
      <div v-else class="space-y-1">
        <h2 class="text-lg font-semibold">What can I help with?</h2>
        <p class="text-sm text-muted">I can read your current tab, any open tab, take screenshots, and click, type or run a site's actions for you.</p>
      </div>
      <div class="flex flex-col gap-2">
        <UButton
          v-for="s in SUGGESTIONS"
          :key="s.label"
          :label="s.label"
          :icon="s.icon"
          color="neutral"
          variant="outline"
          class="justify-start"
          :disabled="!ready"
          @click="send(s.label)"
        />
      </div>
    </div>

    <div v-else class="relative flex-1 min-h-0 flex flex-col">
    <div ref="scroller" class="flex-1 min-h-0 overflow-y-auto" data-chat-scroll @scroll.passive="checkScroll">
    <UChatMessages
      :messages="messages"
      :status="status"
      should-auto-scroll
      :auto-scroll="false"
      class="px-3"
      :assistant="{ actions: [] }"
      :user="{ actions: [], ui: { content: 'text-sm has-[[data-edit-message]]:bg-transparent has-[[data-edit-message]]:p-0', container: 'has-[[data-edit-message]]:max-w-full! has-[[data-edit-message]]:w-full', body: 'has-[[data-edit-message]]:w-full' } }"
      :ui="{ viewport: 'hidden' }"
    >
      <template #actions="{ message }">
        <div v-if="editingId !== message.id" class="flex items-center" :data-message-actions="message.role">
          <!-- Copy: the icon turns to a check and the tooltip says "Copied" for two seconds. -->
          <UTooltip :key="copiedId === message.id ? 'copied' : 'copy'" :text="copiedId === message.id ? 'Copied' : 'Copy'" :open="copiedId === message.id ? true : undefined">
            <UButton
              size="sm"
              :color="copiedId === message.id ? 'success' : 'neutral'"
              variant="ghost"
              :icon="copiedId === message.id ? 'i-lucide-copy-check' : 'i-lucide-copy'"
              :aria-label="copiedId === message.id ? 'Copied' : 'Copy'"
              data-copy
              @click="copy(message)"
            />
          </UTooltip>
          <template v-if="message.role === 'user'">
            <UTooltip text="Branch in new chat">
              <UButton size="sm" color="neutral" variant="ghost" icon="i-lucide-git-branch" aria-label="Branch in new chat" :disabled="busy" @click="branch(message)" />
            </UTooltip>
            <UTooltip text="Edit message">
              <UButton size="sm" color="neutral" variant="ghost" icon="i-lucide-pencil" aria-label="Edit message" :disabled="busy" @click="startEdit(message)" />
            </UTooltip>
          </template>
          <template v-else>
            <UTooltip text="Retry">
              <UButton size="sm" color="neutral" variant="ghost" icon="i-lucide-refresh-cw" aria-label="Retry" :disabled="busy" @click="retry(message)" />
            </UTooltip>
            <UTooltip text="Branch in new chat">
              <UButton size="sm" color="neutral" variant="ghost" icon="i-lucide-git-branch" aria-label="Branch in new chat" :disabled="busy" @click="branch(message)" />
            </UTooltip>
          </template>
        </div>
      </template>
      <template #content="{ message }">
        <form v-if="message.role === 'user' && editingId === message.id" class="w-full space-y-2" data-edit-message @submit.prevent="saveEdit(message)">
          <UTextarea v-model="editText" autoresize :maxrows="10" autofocus class="w-full" aria-label="Edit message" @keydown.enter.exact.prevent="saveEdit(message)" @keydown.esc="editingId = null" />
          <div class="flex justify-end gap-2">
            <UButton label="Cancel" color="neutral" variant="outline" size="sm" @click="editingId = null" />
            <UButton type="submit" label="Send" size="sm" :disabled="!editText.trim() || !ready" />
          </div>
        </form>
        <template v-else-if="message.role === 'user'">
          <div v-if="attachedOf(message).length" class="flex flex-wrap gap-1 mb-1.5">
            <UBadge
              v-for="t in attachedOf(message)"
              :key="t.id"
              color="neutral"
              variant="outline"
              size="sm"
              :avatar="t.favIconUrl ? { src: t.favIconUrl } : undefined"
              :icon="t.favIconUrl ? undefined : 'i-lucide-globe'"
            >
              <span class="truncate max-w-40">{{ t.title }}</span>
            </UBadge>
          </div>
          <p v-for="(part, i) in message.parts.filter(isTextUIPart)" :key="i" class="whitespace-pre-wrap">{{ part.text }}</p>
        </template>
        <div v-else class="space-y-2">
          <template v-for="(part, i) in message.parts" :key="`${message.id}-${i}`">
            <UChatReasoning v-if="isReasoningUIPart(part)" :text="part.text" :streaming="isPartStreaming(part)">
              <ChatMarkdown :value="part.text" :streaming="isPartStreaming(part)" />
            </UChatReasoning>
            <template v-else-if="isToolUIPart(part)">
              <UChatTool
                :text="toolLabel(part).label"
                :suffix="toolLabel(part).suffix"
                :icon="toolLabel(part).icon"
                :streaming="isToolStreaming(part)"
                :error="part.state === 'output-error'"
              >
                <pre v-if="part.state === 'output-error'" class="text-xs text-error whitespace-pre-wrap">{{ part.errorText }}</pre>
              </UChatTool>
              <div
                v-if="pendingAction(part)"
                class="rounded-md border border-warning/40 bg-warning/5 p-3 space-y-2 text-sm"
                data-page-action-confirm
              >
                <p>
                  Run <code class="font-semibold">{{ pendingAction(part)!.name }}</code> on
                  <span class="font-medium">{{ pendingAction(part)!.tab }}</span><template v-if="pendingAction(part)!.frame">, in {{ pendingAction(part)!.frame }}</template>?
                </p>
                <p class="text-xs text-muted break-all">{{ pendingAction(part)!.url }}</p>
                <p v-if="pendingAction(part)!.why" class="text-xs text-warning" data-paused-reason>{{ pendingAction(part)!.why }}</p>
                <p class="text-xs text-muted">The site's own code runs this action and it may change things there. It only runs if the tab is still on this page.</p>
                <pre class="text-xs bg-elevated rounded p-2 overflow-x-auto max-h-48">{{ pendingAction(part)!.args }}</pre>
                <div class="flex flex-wrap gap-2">
                  <UButton size="sm" label="Run" icon="i-lucide-play" @click="answer(pendingAction(part)!.id, true)" />
                  <UButton size="sm" label="Decline" color="neutral" variant="outline" @click="answer(pendingAction(part)!.id, false)" />
                  <UButton size="sm" :label="`Always allow on ${pendingAction(part)!.site}`" :title="`Run ${pendingAction(part)!.name} on ${pendingAction(part)!.site} without asking from now on`" color="neutral" variant="ghost" @click="alwaysAllow(pendingAction(part)!.id, pendingAction(part)!.key)" />
                </div>
              </div>
              <div
                v-if="pendingInput(part)"
                class="rounded-md border border-warning/40 bg-warning/5 p-3 space-y-2 text-sm"
                data-input-confirm
              >
                <p>
                  {{ pendingInput(part)!.verb }} <span class="font-semibold">“{{ pendingInput(part)!.element }}”</span>
                  <span v-if="pendingInput(part)!.kind" class="text-muted">({{ pendingInput(part)!.kind }})</span>
                  on <span class="font-medium">{{ pendingInput(part)!.tab }}</span>?
                </p>
                <p class="text-xs text-muted break-all">{{ pendingInput(part)!.url }}</p>
                <p v-if="pendingInput(part)!.why" class="text-xs text-warning" data-paused-reason>{{ pendingInput(part)!.why }}</p>
                <template v-if="pendingInput(part)!.text !== null">
                  <p class="text-xs text-muted" data-input-label>{{ pendingInput(part)!.vault.length ? 'Placeholder' : 'Exact text' }}{{ pendingInput(part)!.submit ? ', then Enter to send' : '' }}:</p>
                  <pre class="text-xs bg-elevated rounded p-2 overflow-x-auto max-h-48 whitespace-pre-wrap" data-input-text>{{ pendingInput(part)!.text }}</pre>
                  <p v-if="pendingInput(part)!.vault.length" class="text-xs text-muted" data-input-vault>
                    Fills in {{ pendingInput(part)!.vault.join(', ') }} from your vault when it runs. This site can read what is typed into it.
                  </p>
                </template>
                <p class="text-xs text-muted">It only runs if the tab is still on this page. Only confirm actions you asked for: a page can try to tell the model what to do.</p>
                <p v-if="pendingInput(part)!.blocked || pendingInput(part)!.invalid" class="text-xs text-error">{{ pendingInput(part)!.blocked || pendingInput(part)!.invalid }}</p>
                <div class="flex flex-wrap gap-2">
                  <UButton size="sm" label="Run" icon="i-lucide-play" :disabled="!!pendingInput(part)!.blocked || !!pendingInput(part)!.invalid" @click="answer(pendingInput(part)!.id, true)" />
                  <UButton size="sm" label="Decline" color="neutral" variant="outline" @click="answer(pendingInput(part)!.id, false)" />
                </div>
              </div>
              <div
                v-if="pendingMcpCall(part)"
                class="rounded-md border border-warning/40 bg-warning/5 p-3 space-y-2 text-sm"
                data-mcp-confirm
              >
                <p>
                  Call <code class="font-semibold">{{ pendingMcpCall(part)!.name }}</code> on
                  <span class="font-medium">{{ pendingMcpCall(part)!.server }}</span>?
                </p>
                <p class="text-xs text-muted break-all">{{ pendingMcpCall(part)!.url }}</p>
                <p v-if="pendingMcpCall(part)!.why" class="text-xs text-warning" data-paused-reason>{{ pendingMcpCall(part)!.why }}</p>
                <p class="text-xs text-muted">The server does not mark this tool read-only, so it may change things there.</p>
                <pre class="text-xs bg-elevated rounded p-2 overflow-x-auto max-h-48">{{ pendingMcpCall(part)!.args }}</pre>
                <div class="flex flex-wrap gap-2">
                  <UButton size="sm" label="Run" icon="i-lucide-play" @click="answer(pendingMcpCall(part)!.id, true)" />
                  <UButton size="sm" label="Decline" color="neutral" variant="outline" @click="answer(pendingMcpCall(part)!.id, false)" />
                  <UButton v-if="pendingMcpCall(part)!.key" size="sm" label="Always allow this tool" color="neutral" variant="ghost" @click="alwaysAllow(pendingMcpCall(part)!.id, pendingMcpCall(part)!.key)" />
                </div>
              </div>
            </template>
            <ChatMarkdown v-else-if="isTextUIPart(part)" :value="part.text" :streaming="isPartStreaming(part)" class="text-sm" />
          </template>
        </div>
      </template>
    </UChatMessages>
    </div>
    <!-- Scroll to the end: pinned to the bottom of the message area, so it always sits just above the
         prompt box however tall the box grows. -->
    <Transition enter-from-class="opacity-0" leave-to-class="opacity-0" enter-active-class="transition-opacity" leave-active-class="transition-opacity">
      <div v-if="awayFromEnd" class="absolute inset-x-0 bottom-2 flex justify-center pointer-events-none z-10">
        <UButton icon="i-lucide-arrow-down" color="neutral" variant="outline" class="rounded-full pointer-events-auto bg-default" aria-label="Scroll to the end" data-scroll-end @click="scrollToEnd" />
      </div>
    </Transition>
    </div>

    <div class="p-3 pt-0 shrink-0">
      <UAlert
        v-if="error"
        color="error"
        variant="subtle"
        icon="i-lucide-circle-alert"
        :description="lockedError ? 'A key this chat needs is protected by your passphrase. Unlock to continue; your message is not sent again until you send it.' : error.message"
        class="mb-2"
        :close="true"
        @update:open="chat!.clearError()"
      >
        <template v-if="lockedError" #actions>
          <UnlockForm class="w-full" @unlocked="chat!.clearError()" />
        </template>
      </UAlert>
      <UChatPrompt
        ref="prompt"
        v-model="input"
        :status="status"
        :disabled="!ready"
        :placeholder="ready ? 'Ask about this tab or any open tab…' : 'Add a provider and pick a model to start'"
        variant="subtle"
        :maxrows="MAX_ROWS"
        @submit="send()"
      >
        <template #header>
          <!-- Only tabs attached with @. The model is told the active tab and can read any tab, so it needs no chip. -->
          <div v-if="attached.length" class="flex flex-wrap gap-1.5">
            <UBadge
              v-for="t in attached"
              :key="t.id"
              color="primary"
              variant="soft"
              size="md"
              :avatar="t.favIconUrl ? { src: t.favIconUrl } : undefined"
            >
              <span class="truncate max-w-40">{{ t.title }}</span>
              <UButton icon="i-lucide-x" size="xs" variant="link" color="primary" class="p-0" aria-label="Remove tab" @click="attached = attached.filter(a => a.id !== t.id)" />
            </UBadge>
          </div>
        </template>
        <template #footer>
          <div class="flex items-center gap-1 min-w-0">
            <TabPicker v-model="attached" />
            <PermissionPicker />
            <ModelPicker />
          </div>
          <UChatPromptSubmit :status="status" :disabled="!ready" @stop="chat!.stop()" @reload="chat!.regenerate()" />
        </template>
      </UChatPrompt>
    </div>
  </div>
</template>
