import type { UIMessage } from 'ai'
import { exclusive } from './saves.ts'
import { allKeys, area, getAll, keysWith } from './store.ts'
import { currentSecrets, scrub, scrubText } from './redact.ts'

// Conversations, one key per record (see store.ts): a chat's current messages are an immutable
// revision written together with its pointer; title, pin and draft are their own keys; a deleted
// chat has a tombstone that every read honours. Screenshot data URLs are dropped before saving:
// they are large and the model already saw them. Everything written here, and every export, is
// scrubbed of vault secrets (redact.ts): tool results already are, this covers what was typed.
//
// Writes from this panel run one at a time (saves.ts). Other panels write at the same time; the
// layout makes that safe instead of a lock: no write rewrites a key another chat or field uses.
export interface ChatSummary {
  id: string
  title: string
  updatedAt: number
  model?: string
  // A title the user gave it; otherwise it is taken from the first message.
  renamed?: boolean
  pinned?: boolean
  // Only in memory: its save is failing, so it is listed from the panel's copy.
  unsaved?: boolean
}

interface Meta { rev: string, base?: string, updatedAt: number, model?: string, title?: string }
interface Revision { base?: string, messages: UIMessage[] }
const meta = (id: string) => `meta:${id}`
const body = (id: string, rev: string) => `chat:${id}:${rev}`
const titleKey = (id: string) => `title:${id}`
const pinKey = (id: string) => `pin:${id}`
const draftKey = (id: string) => `draft:${id}`
const tomb = (id: string) => `deleted:${id}`
const OTHER_WINDOW = ' · from another window'

// The revision this panel last read or wrote for each chat. A save is written on top of it.
const seen = new Map<string, string>()

async function isDeleted(id: string) {
  return !!(await area().get(tomb(id)))[tomb(id)]
}

// Everything a chat has: its pointer, every revision, title, pin and draft (not the tombstone).
async function chatKeys(id: string) {
  const exact = [meta(id), titleKey(id), pinKey(id), draftKey(id)]
  return (await allKeys()).filter(k => exact.includes(k) || k.startsWith(`chat:${id}:`))
}

// Revisions of one chat, resolved against its pointer. Saves never delete a revision: two panels
// can both write on top of the same revision before either sees the other's, and the pointer then
// names only one of them. Here, the revisions that lead to the current one are history and are
// removed; any other revision is a conflicting sibling, a conversation another panel wrote, and is
// moved into its own chat titled "from another window". Nothing a panel saved is dropped.
async function resolve(id: string, m: Meta, revs: Map<string, Revision>, renamed: string | undefined) {
  const history = new Set<string>()
  for (let r: string | undefined = m.rev; r && !history.has(r); r = revs.get(r)?.base) history.add(r)
  const siblings = [...revs.entries()].filter(([r]) => !history.has(r))
  // A sibling's own ancestors that are not history are part of that sibling's line.
  const tips = siblings.filter(([r]) => !siblings.some(([, other]) => other.base === r))
  const records: Record<string, unknown> = {}
  for (const [r, rev] of tips) {
    const other = `${id}-${r}`
    if (!rev.messages?.length) continue
    records[body(other, r)] = { messages: rev.messages }
    records[meta(other)] = { rev: r, updatedAt: Date.now(), model: m.model, title: titleFrom(rev.messages) } satisfies Meta
    records[titleKey(other)] = `${renamed ?? m.title ?? titleFrom(rev.messages)}${OTHER_WINDOW}`.slice(0, 80)
  }
  // Branches first, so an interruption leaves the sibling where it was and the next listing retries.
  if (Object.keys(records).length) await area().set(records)
  const remove = [...revs.keys()].filter(r => r !== m.rev).map(r => body(id, r))
  if (remove.length) await area().remove(remove)
}

// Keys a deleted chat left behind (a save that raced the delete, a cleanup that failed) are removed,
// and superseded revisions resolved. Best-effort: run while listing, retried on the next listing.
async function sweep(all: string[], metas: Map<string, Meta>, deleted: Set<string>, titles: Map<string, string>) {
  const leftovers = all.filter(k => {
    const m = /^(?:chat|meta|title|pin|draft):([^:]+)/.exec(k)
    return !!m && deleted.has(m[1]!)
  })
  if (leftovers.length) await area().remove(leftovers).catch(() => {})
  for (const [id, m] of metas) {
    if (deleted.has(id)) continue
    const revKeys = all.filter(k => k.startsWith(`chat:${id}:`))
    if (revKeys.length < 2) continue
    const got = await area().get(revKeys)
    const revs = new Map(revKeys.filter(k => k in got).map(k => [k.slice(`chat:${id}:`.length), got[k] as Revision]))
    await resolve(id, m, revs, titles.get(id)).catch(() => {})
  }
}

let sweeping: Promise<void> | null = null
export async function listChats(): Promise<ChatSummary[]> {
  const all = await allKeys()
  const deleted = new Set(all.filter(k => k.startsWith('deleted:')).map(k => k.slice(8)))
  const metas = await getAll<Meta>('meta:')
  const titles = await getAll<string>('title:')
  const pins = new Set((await keysWith('pin:')).map(k => k.slice(4)))
  const out: ChatSummary[] = []
  for (const [id, m] of metas) {
    if (deleted.has(id) || !all.includes(body(id, m.rev))) continue
    const renamed = titles.get(id)
    out.push({ id, title: renamed ?? m.title ?? 'New chat', renamed: renamed !== undefined || undefined, pinned: pins.has(id) || undefined, updatedAt: m.updatedAt, model: m.model })
  }
  // One sweep at a time per panel, queued behind this panel's writes so it never races them.
  sweeping ??= exclusive(() => sweep(all, metas, deleted, titles)).finally(() => { sweeping = null })
  return out.sort((a, b) => b.updatedAt - a.updatedAt)
}

// Wait for this panel's pending cleanup (tests and the listing that follows a sweep).
export const settled = () => sweeping ?? Promise.resolve()

export async function loadChat(id: string): Promise<UIMessage[]> {
  if (await isDeleted(id)) return []
  const { [meta(id)]: m } = await area().get(meta(id)) as { [k: string]: Meta | undefined }
  if (!m) return []
  const { [body(id, m.rev)]: rev } = await area().get(body(id, m.rev)) as { [k: string]: Revision | undefined }
  if (!rev) return []
  seen.set(id, m.rev)
  return rev.messages ?? []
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

// Save a chat's messages as a new revision on top of the one this panel last read, with its pointer,
// in one write. Nothing is deleted here: if another panel wrote on top of the same revision, both
// survive and the listing keeps the other as its own chat. A deleted chat is never written, and one
// deleted while this write was in flight stays deleted (reads honour the tombstone).
export const saveChat = (id: string, raw: UIMessage[], model?: string) => exclusive(async () => {
  if (!raw.length || await isDeleted(id)) return
  const messages = scrub(raw, await currentSecrets())
  const { [meta(id)]: current, [PENDING_PIN]: pendingPin } = await area().get([meta(id), PENDING_PIN]) as { [k: string]: any }
  const rev = crypto.randomUUID()
  const base = seen.get(id) ?? current?.rev
  const records: Record<string, unknown> = {
    [body(id, rev)]: { base, messages: stripImages(messages) } satisfies Revision,
    [meta(id)]: { rev, base, updatedAt: Date.now(), model: model ?? current?.model, title: titleFrom(messages) } satisfies Meta
  }
  if (pendingPin === id) records[pinKey(id)] = 1
  await area().set(records)
  seen.set(id, rev)
  if (pendingPin === id) await area().remove(PENDING_PIN).catch(() => {})
})

const PENDING_PIN = 'pendingPin'
export const pinWhenSaved = (id: string | null) => exclusive(async () => {
  if (id) await area().set({ [PENDING_PIN]: id })
  else await area().remove(PENDING_PIN)
})

export const pinChat = (id: string, pinned: boolean) => exclusive(async () => {
  if (await isDeleted(id)) return
  if (pinned) await area().set({ [pinKey(id)]: 1 })
  else await area().remove(pinKey(id))
})

export const renameChat = (id: string, title: string) => exclusive(async () => {
  if (!title.trim() || await isDeleted(id)) return
  await area().set({ [titleKey(id)]: scrubText(title.trim(), await currentSecrets()).slice(0, 80) })
})

// What was typed but not sent, per chat, so it survives closing the panel. Temporary chats keep none.
export const saveDraft = (id: string, text: string) => exclusive(async () => {
  if (await isDeleted(id)) return
  if (text) await area().set({ [draftKey(id)]: scrubText(text, await currentSecrets()) })
  else await area().remove(draftKey(id))
})
export async function loadDraft(id: string): Promise<string> {
  if (await isDeleted(id)) return ''
  const { [draftKey(id)]: text = '' } = await area().get(draftKey(id))
  return typeof text === 'string' ? text : ''
}

// The chat the panel had open, saved or still new, so closing and reopening the panel comes back
// to it. A temporary chat is never remembered, and a deleted one is never reopened.
const OPEN = 'openChat'
export const rememberOpen = (id: string | null) => exclusive(async () => {
  if (id) await area().set({ [OPEN]: id })
  else await area().remove(OPEN)
})
export async function lastOpen(): Promise<string | null> {
  const { [OPEN]: id } = await area().get(OPEN)
  if (typeof id !== 'string' || await isDeleted(id)) return null
  return id
}

// The tombstone is the deletion: written first, on its own, and honoured by every read from then
// on. Removing the chat's keys afterwards only frees space; if that fails, the listing retries it.
export const deleteChat = (id: string) => exclusive(async () => {
  await area().set({ [tomb(id)]: Date.now() })
  seen.delete(id)
  await area().remove(await chatKeys(id)).catch(() => {})
})

// A new chat that starts with a copy of another's messages (up to the point it branched from),
// named after it, and optionally with a message ready in its prompt box.
export const branchChat = (raw: UIMessage[], rawFrom: string, model?: string, rawDraft = '') => exclusive(async () => {
  const secrets = await currentSecrets()
  const messages = scrub(raw, secrets), from = scrubText(rawFrom, secrets), draft = scrubText(rawDraft, secrets)
  const id = crypto.randomUUID(), rev = crypto.randomUUID()
  const records: Record<string, unknown> = {
    [body(id, rev)]: { messages: stripImages(messages) } satisfies Revision,
    [meta(id)]: { rev, updatedAt: Date.now(), model, title: titleFrom(messages) } satisfies Meta,
    [titleKey(id)]: `Branch · ${from}`.slice(0, 80)
  }
  if (draft) records[draftKey(id)] = draft
  await area().set(records)
  seen.set(id, rev)
  return id
})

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
