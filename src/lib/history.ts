import type { UIMessage } from 'ai'

// Conversations live in chrome.storage.local under one key per chat, plus an index.
// Screenshot data URLs are dropped before saving: they are large and the model already saw them.
export interface ChatSummary {
  id: string
  title: string
  updatedAt: number
  model?: string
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
  const index = (await listChats()).filter(c => c.id !== id)
  index.push({ id, title: titleFrom(messages), updatedAt: Date.now(), model })
  await chrome.storage.local.set({ [key(id)]: stripImages(messages), [INDEX]: index })
}

export async function deleteChat(id: string) {
  const index = (await listChats()).filter(c => c.id !== id)
  await chrome.storage.local.remove(key(id))
  await chrome.storage.local.set({ [INDEX]: index })
}
