import type { UIMessage } from 'ai'
import { exclusive, exclusiveWith } from './saves.ts'
import { allKeys, area, getAll, keysWith } from './store.ts'
import { currentSecrets, scrub, scrubText } from './redact.ts'
import { Locked, protectedWrite, refreshLock } from './unlock.ts'
import { formOf, plainOf } from './protect.ts'
import type { Unlocked } from './lock.ts'

// Conversations, one key per record (see store.ts): a chat's current messages are an immutable
// revision written together with its pointer; title, pin and draft are their own keys; a deleted
// chat has a tombstone that every read honours. Screenshot data URLs are dropped before saving:
// they are large and the model already saw them. Everything written here, and every export, is
// scrubbed of vault secrets (redact.ts): tool results already are, this covers what was typed.
//
// Writes from this panel run one at a time (saves.ts). Other panels write at the same time; the
// layout makes that safe instead of a lock: no write rewrites a key another chat or field uses.
//
// Optional chat encryption (Settings → Passphrase): revisions, renamed titles and drafts are sealed
// whole, and a pointer's automatic title is sealed in place (protect.ts). Pointers keep their
// revision, time and model readable, so listing and resolving work while locked. While locked a
// chat is listed as "Locked chat", cannot be opened, exported or written (a write throws Locked,
// so nothing is overwritten with an empty or partial copy), and unsaved work stays in memory.
// While on, chat writes take the protection lock before this panel's queue, like other protected
// writes, so they never interleave with a conversion.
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
  // Sealed and this session is locked: no title or messages can be shown.
  locked?: boolean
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

// How chat records are stored right now: plain, sealed with the unlocked key, or locked.
type Form = { seal: false } | { seal: true, key: Unlocked } | { locked: true }
async function chatForm(): Promise<Form> {
  const { config, unlocked } = await refreshLock()
  if (!config?.chats) return { seal: false }
  return unlocked ? { seal: true, key: unlocked } : { locked: true }
}
// Records in the stored form for a write. Throws Locked while locked: nothing is written.
async function stored(form: Form, records: Record<string, unknown>) {
  if ('locked' in form) throw new Locked('Your chat history')
  if (!form.seal) return records
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(records)) out[k] = await formOf(form.key, k, v, true)
  return out
}
// A record as read: plain, opened, or locked / damaged.
async function readable<T>(form: Form, k: string, v: unknown): Promise<{ value?: T, locked?: boolean, damaged?: boolean }> {
  if (v === undefined) return {}
  const key = 'seal' in form && form.seal ? form.key : null
  const p = await plainOf(key, k, v)
  if (p.ok) return { value: p.value as T }
  return 'locked' in form ? { locked: true } : { damaged: true }
}
// A chat write. While a passphrase is set it runs under the protection lock (taken before the
// queue), because any conversion may rewrite chat records in one `set` and must not put back a
// pointer this write just moved. With no passphrase no conversion touches chats, so the queue is
// enough. A write that decided before a passphrase was set re-checks inside the queue and, if one
// now is, starts again under the lock.
const RETRY = Symbol('retry')
async function chatWrite<T>(fn: (form: Form) => Promise<T>): Promise<T> {
  const needsLock = async () => !!(await refreshLock()).config
  if ('locked' in (await chatForm())) throw new Locked('Your chat history')
  if (!(await needsLock())) {
    const r = await exclusive<T | typeof RETRY>(async () => (await needsLock()) ? RETRY : fn(await chatForm()))
    if (r !== RETRY) return r as T
  }
  return exclusiveWith<T>(protectedWrite, async () => fn(await chatForm()))
}

export class LockedChat extends Error {
  constructor() { super('This chat is protected by your passphrase. Unlock to read it.') }
}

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
async function resolve(form: Form, id: string, m: Meta, revs: Map<string, Revision>, renamed: string | undefined) {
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
  if (Object.keys(records).length) await area().set(await stored(form, records))
  const remove = [...revs.keys()].filter(r => r !== m.rev).map(r => body(id, r))
  if (remove.length) await area().remove(remove)
}

// Keys a deleted chat left behind (a save that raced the delete, a cleanup that failed) are removed,
// and superseded revisions resolved. Best-effort: run while listing, retried on the next listing.
async function sweep(all: string[], metas: Map<string, Meta>, deleted: Set<string>, titles: Map<string, string>) {
  const form = await chatForm()
  const leftovers = all.filter(k => {
    const m = /^(?:chat|meta|title|pin|draft):([^:]+)/.exec(k)
    return !!m && deleted.has(m[1]!)
  })
  if (leftovers.length) await area().remove(leftovers).catch(() => {})
  for (const [id, m] of metas) {
    if (deleted.has(id)) continue
    const revKeys = all.filter(k => k.startsWith(`chat:${id}:`))
    if (revKeys.length < 2) continue
    // Resolving reads every revision; while locked it waits for the next listing after unlock.
    if ('locked' in form) continue
    const got = await area().get(revKeys)
    const revs = new Map<string, Revision>()
    for (const k of revKeys) {
      if (!(k in got)) continue
      const r = await readable<Revision>(form, k, got[k])
      if (r.value) revs.set(k.slice(`chat:${id}:`.length), r.value)
    }
    if (revs.size !== revKeys.filter(k => k in got).length) continue
    await resolve(form, id, m, revs, titles.get(id)).catch(() => {})
  }
}

let sweeping: Promise<void> | null = null
export async function listChats(): Promise<ChatSummary[]> {
  const form = await chatForm()
  const all = await allKeys()
  const deleted = new Set(all.filter(k => k.startsWith('deleted:')).map(k => k.slice(8)))
  const rawMetas = await getAll<unknown>('meta:')
  const rawTitles = await getAll<unknown>('title:')
  const metas = new Map<string, Meta>()
  const titles = new Map<string, string>()
  const lockedIds = new Set<string>()
  for (const [id, v] of rawMetas) {
    const r = await readable<Meta>(form, meta(id), v)
    if (r.value) metas.set(id, r.value)
    else if (r.locked || r.damaged) { lockedIds.add(id); metas.set(id, { ...(v as Meta), title: undefined }) }
  }
  for (const [id, v] of rawTitles) {
    const r = await readable<string>(form, titleKey(id), v)
    if (typeof r.value === 'string') titles.set(id, r.value)
    else if (r.locked || r.damaged) lockedIds.add(id)
  }
  const pins = new Set((await keysWith('pin:')).map(k => k.slice(4)))
  const out: ChatSummary[] = []
  for (const [id, m] of metas) {
    if (deleted.has(id) || !all.includes(body(id, m.rev))) continue
    if (lockedIds.has(id)) { out.push({ id, title: 'Locked chat', locked: true, pinned: pins.has(id) || undefined, updatedAt: m.updatedAt, model: m.model }); continue }
    const renamed = titles.get(id)
    out.push({ id, title: renamed ?? m.title ?? 'New chat', renamed: renamed !== undefined || undefined, pinned: pins.has(id) || undefined, updatedAt: m.updatedAt, model: m.model })
  }
  // One sweep at a time per panel, queued behind this panel's writes so it never races them.
  sweeping ??= exclusive(() => sweep(all, metas, deleted, titles)).finally(() => { sweeping = null })
  return out.sort((a, b) => b.updatedAt - a.updatedAt)
}

// Wait for this panel's pending cleanup (tests and the listing that follows a sweep).
export const settled = () => sweeping ?? Promise.resolve()

// Throws LockedChat for a sealed chat while locked (never an empty chat in its place), and an
// error for one that cannot be read.
export async function loadChat(id: string): Promise<UIMessage[]> {
  if (await isDeleted(id)) return []
  const form = await chatForm()
  const { [meta(id)]: m } = await area().get(meta(id)) as { [k: string]: Meta | undefined }
  if (!m) return []
  const raw = (await area().get(body(id, m.rev)))[body(id, m.rev)]
  if (raw === undefined) return []
  const r = await readable<Revision>(form, body(id, m.rev), raw)
  if (r.locked) throw new LockedChat()
  if (!r.value) throw new Error('This chat could not be read: it was changed or damaged.')
  seen.set(id, m.rev)
  return r.value.messages ?? []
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
export const saveChat = (id: string, raw: UIMessage[], model?: string) => chatWrite(async form => {
  if (!raw.length || await isDeleted(id)) return
  const messages = scrub(raw, await currentSecrets())
  const { [meta(id)]: current, [PENDING_PIN]: pendingPin } = await area().get([meta(id), PENDING_PIN]) as { [k: string]: any }
  const rev = crypto.randomUUID()
  const base = seen.get(id) ?? current?.rev
  const records: Record<string, unknown> = {
    [body(id, rev)]: { base, messages: stripImages(messages) } satisfies Revision,
    [meta(id)]: { rev, base, updatedAt: Date.now(), model: model ?? current?.model, title: titleFrom(messages) } satisfies Meta
  }
  const out = await stored(form, records)
  if (pendingPin === id) out[pinKey(id)] = 1
  await area().set(out)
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

export const renameChat = (id: string, title: string) => chatWrite(async form => {
  if (!title.trim() || await isDeleted(id)) return
  await area().set(await stored(form, { [titleKey(id)]: scrubText(title.trim(), await currentSecrets()).slice(0, 80) }))
})

// What was typed but not sent, per chat, so it survives closing the panel. Temporary chats keep none.
// While locked a draft is neither written nor removed: an empty prompt in a locked chat must not
// erase the stored draft.
export const saveDraft = (id: string, text: string) => chatWrite(async form => {
  if (await isDeleted(id)) return
  if ('locked' in form) throw new Locked('Your chat history')
  if (text) await area().set(await stored(form, { [draftKey(id)]: scrubText(text, await currentSecrets()) }))
  else await area().remove(draftKey(id))
})
export async function loadDraft(id: string): Promise<string> {
  if (await isDeleted(id)) return ''
  const raw = (await area().get(draftKey(id)))[draftKey(id)]
  const r = await readable<string>(await chatForm(), draftKey(id), raw)
  if (r.locked) throw new LockedChat()
  return typeof r.value === 'string' ? r.value : ''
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
export const branchChat = (raw: UIMessage[], rawFrom: string, model?: string, rawDraft = '') => chatWrite(async form => {
  const secrets = await currentSecrets()
  const messages = scrub(raw, secrets), from = scrubText(rawFrom, secrets), draft = scrubText(rawDraft, secrets)
  const id = crypto.randomUUID(), rev = crypto.randomUUID()
  const records: Record<string, unknown> = {
    [body(id, rev)]: { messages: stripImages(messages) } satisfies Revision,
    [meta(id)]: { rev, updatedAt: Date.now(), model, title: titleFrom(messages) } satisfies Meta,
    [titleKey(id)]: `Branch · ${from}`.slice(0, 80)
  }
  if (draft) records[draftKey(id)] = draft
  await area().set(await stored(form, records))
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
