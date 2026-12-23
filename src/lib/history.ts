import type { UIMessage } from 'ai'

// Conversations live in chrome.storage.local under one key per chat, plus an index.
// Screenshot data URLs are dropped before saving: they are large and the model already saw them.
export interface ChatSummary {
  id: string
  title: string
  updatedAt: number
  model?: string
  // A title the user gave it; otherwise it is taken from the first message.
  renamed?: boolean
  pinned?: boolean
}

const INDEX = 'chats'
const key = (id: string) => `chat:${id}`

export async function listChats(): Promise<ChatSummary[]> {
  const { [INDEX]: index = [] } = await chrome.storage.local.get(INDEX)
  return (index as ChatSummary[]).sort((a, b) => b.updatedAt - a.updatedAt)
}

export async function loadChat(id: string): Promise<UIMessage[]> {
  const { [key(id)]: messages = [] } = await chrome.storage.local.get(key(id))
  return messages as UIMessage[]
}

function stripImages(messages: UIMessage[]): UIMessage[] {
  return JSON.parse(JSON.stringify(messages, (k, v) =>
    k === 'dataUrl' && typeof v === 'string' ? '[screenshot omitted]' : v))
}

export function titleFrom(messages: UIMessage[]) {
  const first = messages.find(m => m.role === 'user')
  const text = first?.parts.find(p => p.type === 'text')
  return (text && 'text' in text ? text.text : '').replace(/\s+/g, ' ').trim().slice(0, 60) || 'New chat'
}

export async function saveChat(id: string, messages: UIMessage[], model?: string) {
  if (!messages.length) return
  const all = await listChats()
  const previous = all.find(c => c.id === id)
  const index = all.filter(c => c.id !== id)
  // "New chat in Pinned" marks a chat before it exists; it is pinned when first saved.
  const { [PENDING_PIN]: pendingPin } = await chrome.storage.local.get(PENDING_PIN)
  index.push({
    id,
    title: previous?.renamed ? previous.title : titleFrom(messages),
    renamed: previous?.renamed,
    pinned: previous?.pinned || pendingPin === id || undefined,
    updatedAt: Date.now(),
    model: model ?? previous?.model
  })
  await chrome.storage.local.set({ [key(id)]: stripImages(messages), [INDEX]: index })
  if (pendingPin === id) await chrome.storage.local.remove(PENDING_PIN)
}

const PENDING_PIN = 'pendingPin'
export async function pinWhenSaved(id: string | null) {
  if (id) await chrome.storage.local.set({ [PENDING_PIN]: id })
  else await chrome.storage.local.remove(PENDING_PIN)
}

export async function pinChat(id: string, pinned: boolean) {
  const index = await listChats()
  const chat = index.find(c => c.id === id)
  if (!chat) return
  chat.pinned = pinned || undefined
  await chrome.storage.local.set({ [INDEX]: index })
}

export async function renameChat(id: string, title: string) {
  const index = await listChats()
  const chat = index.find(c => c.id === id)
  if (!chat || !title.trim()) return
  chat.title = title.trim().slice(0, 80)
  chat.renamed = true
  await chrome.storage.local.set({ [INDEX]: index })
}

// What was typed but not sent, per chat, so it survives closing the panel. Temporary chats keep none.
const draftKey = (id: string) => `draft:${id}`
export async function saveDraft(id: string, text: string) {
  if (text) await chrome.storage.local.set({ [draftKey(id)]: text })
  else await chrome.storage.local.remove(draftKey(id))
}
export async function loadDraft(id: string): Promise<string> {
  const { [draftKey(id)]: text = '' } = await chrome.storage.local.get(draftKey(id))
  return typeof text === 'string' ? text : ''
}

// The chat the panel had open, saved or still new, so closing and reopening the panel comes back
// to it. A temporary chat is never remembered.
const OPEN = 'openChat'
export async function rememberOpen(id: string | null) {
  if (id) await chrome.storage.local.set({ [OPEN]: id })
  else await chrome.storage.local.remove(OPEN)
}
export async function lastOpen(): Promise<string | null> {
  const { [OPEN]: id } = await chrome.storage.local.get(OPEN)
  return typeof id === 'string' ? id : null
}

export async function deleteChat(id: string) {
  const index = (await listChats()).filter(c => c.id !== id)
  await chrome.storage.local.remove([key(id), draftKey(id)])
  await chrome.storage.local.set({ [INDEX]: index })
  if (await lastOpen() === id) await rememberOpen(null)
}

// A new chat that starts with a copy of another's messages (up to the point it branched from),
// named after it, and optionally with a message ready in its prompt box.
export async function branchChat(messages: UIMessage[], from: string, model?: string, draft = '') {
  const id = crypto.randomUUID()
  const index = (await listChats()).filter(c => c.id !== id)
  index.push({ id, title: `Branch · ${from}`.slice(0, 80), renamed: true, updatedAt: Date.now(), model })
  await chrome.storage.local.set({ [key(id)]: stripImages(messages), [INDEX]: index })
  await saveDraft(id, draft)
  return id
}

// Export a whole chat: Markdown to read or share, JSON with every message and tool call as saved.
type ToolLike = { type: string, toolName?: string, input?: unknown, output?: unknown, errorText?: string, state?: string }
const toolName = (p: ToolLike) => p.toolName ?? p.type.replace(/^tool-/, '')

export function chatToMarkdown(title: string, messages: UIMessage[], model?: string) {
  const lines = [`# ${title}`, '', `Exported ${new Date().toLocaleString()}${model ? ` · ${model}` : ''}`, '']
  for (const m of stripImages(messages)) {
    lines.push(m.role === 'user' ? '## You' : '## Assistant', '')
    const tabs = (m.metadata as { tabs?: { title: string, url: string }[] } | undefined)?.tabs
    if (tabs?.length) lines.push(`Attached: ${tabs.map(t => `[${t.title}](${t.url})`).join(', ')}`, '')
    for (const p of m.parts) {
      if (p.type === 'text') lines.push(p.text.trim(), '')
      else if (p.type.startsWith('tool-') || p.type === 'dynamic-tool') {
        const t = p as ToolLike
        const what = t.state === 'output-error' ? `failed: ${t.errorText}` : t.state === 'output-denied' ? 'declined' : 'ran'
        // Tab ids mean nothing outside this browser session, so they are left out.
        const { tabId: _, ...input } = (t.input ?? {}) as Record<string, unknown>
        lines.push(`> Tool \`${toolName(t)}\` ${what}${Object.keys(input).length ? ` with \`${JSON.stringify(input)}\`` : ''}`, '')
      }
    }
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n'
}

export function chatToJson(title: string, messages: UIMessage[], model?: string) {
  return JSON.stringify({ title, model, exportedAt: new Date().toISOString(), messages: stripImages(messages) }, null, 2) + '\n'
}

export function fileName(title: string, ext: string) {
  const base = title.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'chat'
  return `${base}.${ext}`
}
