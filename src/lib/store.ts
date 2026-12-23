// Storage layout: one key per record, so writes from different panels never read-modify-write the
// same key. A panel only sets or removes the keys of the change it makes. That is what lets several
// panels write at once without a shared lock (a Web Lock held by one stalled panel froze every other
// panel's saves, so it was dropped). Each panel still runs its own writes one at a time (saves.ts).
//
// Chats
//   meta:<id>         { rev, base?, updatedAt, model, title }   points at the current revision
//   chat:<id>:<rev>   { base?, messages }                       an immutable revision; base is the
//                                                               revision it was written on top of
//   title:<id>        string        a title the user gave it (rename)
//   pin:<id>          1             pinned
//   draft:<id>        string        typed but not sent
//   deleted:<id>      timestamp     tombstone: authoritative on every read
// Settings
//   pref:<field>      providerId | model | systemPrompt | permissionMode
//   provider:<id>     Provider        mcp:<id>  McpServer        allow:<key>  1
//   cred:<id>         string  (local when remembered, session otherwise)
//
// Older installs kept everything in a few shared keys (chats, chat:<id>, settings, keys); migrate()
// moves them, before anything else reads or writes.

export const area = () => chrome.storage.local
export const session = () => chrome.storage.session

// getKeys() arrived in Chrome 130; the extension supports 116, so fall back to reading everything.
export async function allKeys(where: chrome.storage.StorageArea = area()): Promise<string[]> {
  const fast = (where as { getKeys?: () => Promise<string[]> }).getKeys
  if (typeof fast === 'function') return fast.call(where)
  return Object.keys(await where.get(null))
}

export async function keysWith(prefix: string, where = area()) {
  return (await allKeys(where)).filter(k => k.startsWith(prefix))
}

export async function getAll<T>(prefix: string, where = area()): Promise<Map<string, T>> {
  const keys = await keysWith(prefix, where)
  if (!keys.length) return new Map()
  const got = await where.get(keys)
  return new Map(keys.filter(k => k in got).map(k => [k.slice(prefix.length), got[k] as T]))
}

const MIGRATED = 'layout'
const LAYOUT = 2
const LEGACY = ['chats', 'settings', 'keys']

// Restart-safe and safe to run in several panels at once: every step is idempotent. Legacy records
// map to fixed keys (the revision id is derived from the chat id), the copy never overwrites a key
// that already exists (a newer write after a partial migration wins), the legacy keys are removed
// only after the copy, and the marker is written last, so an interrupted or failed cleanup is
// simply redone on the next start.
export async function migrate() {
  const local = area()
  const { [MIGRATED]: done } = await local.get(MIGRATED)
  if (done === LAYOUT) return
  const old = await local.get(LEGACY)
  const sess = await session().get('keys')
  const next: Record<string, unknown> = {}
  const drop: string[] = []

  type OldSummary = { id: string, title: string, updatedAt: number, model?: string, renamed?: boolean, pinned?: boolean }
  const index = (Array.isArray(old.chats) ? old.chats : []) as OldSummary[]
  if (old.chats !== undefined) drop.push('chats')
  if (index.length) {
    const bodies = await local.get(index.map(c => `chat:${c.id}`))
    for (const c of index) {
      const rev = `legacy-${c.id}`
      const messages = bodies[`chat:${c.id}`]
      if (Array.isArray(messages)) {
        next[`chat:${c.id}:${rev}`] = { messages }
        // The automatic title is kept as the chat's title; only a user's rename is a title: key.
        next[`meta:${c.id}`] = { rev, updatedAt: c.updatedAt, model: c.model, title: c.title }
      }
      if (c.renamed) next[`title:${c.id}`] = c.title
      if (c.pinned) next[`pin:${c.id}`] = 1
      drop.push(`chat:${c.id}`)
    }
  }
  const s = old.settings as Record<string, unknown> | undefined
  if (s) {
    for (const f of ['providerId', 'model', 'systemPrompt', 'permissionMode']) if (s[f] !== undefined) next[`pref:${f}`] = s[f]
    for (const p of (s.providers ?? []) as Array<{ id: string }>) next[`provider:${p.id}`] = p
    for (const m of (s.mcpServers ?? []) as Array<{ id: string }>) next[`mcp:${m.id}`] = m
    for (const k of (s.allowedTools ?? []) as string[]) next[`allow:${k}`] = 1
    drop.push('settings')
  }
  // A credential lives in exactly one area: session ones stay in session storage.
  const sessionCreds = (sess.keys ?? {}) as Record<string, string>
  for (const [id, v] of Object.entries((old.keys ?? {}) as Record<string, string>)) if (!(id in sessionCreds)) next[`cred:${id}`] = v
  if (old.keys !== undefined) drop.push('keys')
  const sessNext: Record<string, string> = {}
  for (const [id, v] of Object.entries(sessionCreds)) sessNext[`cred:${id}`] = v

  // Never overwrite what is already there: a key written after an earlier, partial run is newer.
  const existing = new Set(await allKeys(local))
  const fresh = Object.fromEntries(Object.entries(next).filter(([k]) => !existing.has(k)))
  const sessExisting = new Set(await allKeys(session()))
  const sessFresh = Object.fromEntries(Object.entries(sessNext).filter(([k]) => !sessExisting.has(k)))
  if (Object.keys(sessFresh).length) await session().set(sessFresh)
  if (Object.keys(fresh).length) await local.set(fresh)
  if (sess.keys !== undefined) await session().remove('keys')
  if (drop.length) await local.remove(drop)
  await local.set({ [MIGRATED]: LAYOUT })
}
