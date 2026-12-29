// The vault: named values the agent can type into pages on any site, like a personal .env. One
// namespace per Chrome profile, shared by every site, chat, window and permission mode.
//
//   Env     readable. Shown in Settings, may appear in chats and exports. {{env:NAME}} can sit
//           inside ordinary text.
//   Secret  write-only. Never shown again after saving, never sent to the model, never returned by
//           a tool. {{vault:NAME}} must be the whole text typed into a field.
//
// Storage, one immutable record per save, metadata and value always in the same area:
//   vault:<id>:<rev>     { id, name, kind, remember, updatedAt }
//   vaultval:<id>:<rev>  the value
// Remembered entries live in local storage, the rest in session storage (gone when Chrome closes).
// A record counts only when both keys are in the same area. The current version of an entry is its
// newest complete record (updatedAt, then rev), in either area. A save writes a new record and then
// removes only records older than its own, so a delayed cleanup in one window can never remove a
// newer save from another. A move to session only is not reported as done while an older
// remembered record could come back after a restart. Records written before revisions existed
// (vault:<id>) read as the oldest revision.
import { ref } from 'vue'
import { allKeys, area, getAll, session } from './store.ts'
import { exclusive } from './saves.ts'
import { Locked, openFromLocal, protectedWrite, sealForLocal } from './unlock.ts'

export type VaultKind = 'env' | 'secret'
// updatedAt changes on every save: an approved action that types an entry is refused if the entry
// changed after it was approved.
export interface VaultEntry { id: string, name: string, kind: VaultKind, remember: boolean, updatedAt: number, rev: string, lingering?: boolean }

export const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
export const MAX_VALUE = 5000
// Shorter secrets would match ordinary page text when they are scrubbed from what the agent reads.
export const MIN_SECRET = 4

export const entries = ref<VaultEntry[]>([])

// Secret values replaced or removed this browser session, still scrubbed from what the agent reads
// (a page can keep showing an old value). Session storage only, gone when Chrome closes, so every
// panel covers them, and capped.
const RETIRED = 'vaultretired'
const MAX_RETIRED = 50
const metaKey = (id: string, rev: string) => rev ? `vault:${id}:${rev}` : `vault:${id}`
const valueKey = (id: string, rev: string) => rev ? `vaultval:${id}:${rev}` : `vaultval:${id}`
const newer = (x: Pick<VaultEntry, 'updatedAt' | 'rev'>, y: Pick<VaultEntry, 'updatedAt' | 'rev'>) => x.updatedAt > y.updatedAt || (x.updatedAt === y.updatedAt && x.rev > y.rev)
const where = (remember: boolean) => remember ? area() : session()

export const placeholder = (e: Pick<VaultEntry, 'name' | 'kind'>) => e.kind === 'secret' ? `{{vault:${e.name}}}` : `{{env:${e.name}}}`

// Every complete record in both areas, oldest first per entry.
export interface StoredRecord extends VaultEntry { where: chrome.storage.StorageArea }
export async function readRecords(): Promise<StoredRecord[]> {
  const out: StoredRecord[] = []
  for (const a of [area(), session()]) {
    const metas = await getAll<VaultEntry>('vault:', a)
    if (!metas.size) continue
    const parsed = [...metas].map(([k, m]) => { const [id = '', rev = ''] = k.split(':'); return { id, rev, m } })
    const values = await a.get(parsed.map(r => valueKey(r.id, r.rev)))
    for (const { id, rev, m } of parsed) {
      if (!(valueKey(id, rev) in values) || !m || !NAME.test(m.name)) continue
      out.push({ id, rev, name: m.name, kind: m.kind === 'env' ? 'env' : 'secret', remember: a === area(), updatedAt: Number(m.updatedAt) || 0, where: a })
    }
  }
  return out.sort((x, y) => newer(x, y) ? 1 : newer(y, x) ? -1 : 0)
}

// The current version of each entry: its newest complete record.
async function readEntries(): Promise<VaultEntry[]> {
  const found = new Map<string, VaultEntry>()
  const records = await readRecords()
  for (const { where: _, ...r } of records) found.set(r.id, r)
  // A session-only entry with an older remembered record still on the device (a move whose cleanup
  // and undo both failed): shown, so it is not mistaken for gone after a restart.
  for (const e of found.values()) if (!e.remember && records.some(r => r.id === e.id && r.remember)) e.lingering = true
  // Keep the order entries were shown in; new ones sort by name.
  const before = entries.value.map(e => e.id)
  return [...found.values()].sort((x, y) => (before.indexOf(x.id) + 1 || 1e9) - (before.indexOf(y.id) + 1 || 1e9) || x.name.localeCompare(y.name))
}

// A record's value. A remembered Secret is sealed while a passphrase is set: opened here, or Locked.
async function valueOf(e: VaultEntry) {
  const k = valueKey(e.id, e.rev)
  const v = (await where(e.remember).get(k))[k]
  if (typeof v === 'string' || v === undefined) return v as string | undefined
  if (!e.remember) return undefined
  const opened = await openFromLocal(k, v)
  if (opened.locked) throw new Locked(e.name)
  if (opened.unreadable) throw new Error(`${e.name} could not be read: it was changed or damaged. Replace it in Settings → Vault.`)
  return opened.value
}

// Remove this entry's records older than `than`, in both areas, read fresh. Records are never
// rewritten, so removing an older key never touches a newer save. Returns what could not be removed.
async function removeOlder(id: string, than: Pick<VaultEntry, 'updatedAt' | 'rev'> | null) {
  const left: StoredRecord[] = []
  for (const a of [area(), session()]) {
    const keys = (await allKeys(a)).filter(k => k.startsWith(`vault:${id}`) || k.startsWith(`vaultval:${id}`))
    const revs = new Map<string, number>()
    const metas = await a.get(keys.filter(k => k.startsWith('vault:')))
    for (const k of keys) {
      const rev = k.split(':')[2] ?? ''
      const m = metas[metaKey(id, rev)] as VaultEntry | undefined
      revs.set(rev, m ? Number(m.updatedAt) || 0 : -1)
    }
    for (const [rev, updatedAt] of revs) {
      // A value without metadata is a leftover (every save writes both keys in one call): always
      // removable. A complete record goes only when it is older than this save.
      if (than && updatedAt >= 0 && !newer(than, { updatedAt, rev })) continue
      const rec = { id, rev, updatedAt, name: '', kind: 'secret' as const, remember: a === area(), where: a }
      // Metadata first, so the record stops counting at once; then the value.
      if (updatedAt >= 0) {
        try { await a.remove(metaKey(id, rev)) } catch { left.push(rec); continue }
      }
      try { await a.remove(valueKey(id, rev)) } catch { left.push({ ...rec, updatedAt: -1 }) }
    }
  }
  return left
}

export async function loadVault() {
  entries.value = await readEntries()
}

const reload = () => exclusive(loadVault)
if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener(changes => {
    if (Object.keys(changes).some(k => /^vault(val)?:/.test(k))) reload().catch(() => {})
  })
}

export function validate(e: { id?: string, name: string, kind: VaultKind, value?: string }, list = entries.value): string | null {
  if (!NAME.test(e.name)) return 'Use letters, digits and underscores, starting with a letter or underscore, like LOGIN_PASSWORD.'
  if (list.some(x => x.name === e.name && x.id !== e.id)) return `There is already an entry named ${e.name}.`
  if (e.value !== undefined) {
    if (!e.value.length) return 'Enter a value.'
    if (e.value.length > MAX_VALUE) return `Values can be ${MAX_VALUE} characters at most.`
    if (e.kind === 'secret' && e.value.length < MIN_SECRET) return `Secrets need at least ${MIN_SECRET} characters.`
  }
  return null
}

// Add or change an entry. `value` undefined keeps the stored value (a secret's metadata edit).
// The new record (value and metadata in one set call, which Chrome applies whole) goes into the
// target area, then older records are removed. Moving to session only must also remove every older
// remembered record; if one cannot be removed, the new record is withdrawn and the save fails, so
// it never looks done while a remembered copy could return after a restart.
export function saveEntry(input: { id?: string, name: string, kind: VaultKind, remember: boolean, value?: string }) {
  return exclusive(async () => {
    const current = await readEntries()
    const old = input.id ? current.find(e => e.id === input.id) : undefined
    if (input.id && !old) throw new Error('This entry was removed in another window.')
    const invalid = validate({ ...input, value: input.value ?? (old ? undefined : '') }, current)
    if (invalid) throw new Error(invalid)
    if (old && old.kind !== input.kind) throw new Error('An entry keeps its kind. Remove it and add a new one instead.')
    const id = old?.id ?? crypto.randomUUID()
    let value = input.value
    if (value === undefined) {
      value = await valueOf(old!)
      if (value === undefined) throw new Error('The stored value is missing. Replace it with a new one.')
    }
    const updatedAt = Math.max(Date.now(), (old?.updatedAt ?? 0) + 1)
    const rev = `${updatedAt.toString(36)}${crypto.randomUUID().slice(0, 8)}`
    const meta: VaultEntry = { id, name: input.name, kind: input.kind, remember: input.remember, updatedAt, rev }
    if (old?.kind === 'secret' && input.value !== undefined) await retire(old)
    const into = where(input.remember)
    // Under the protection lock, so a conversion never runs between reading the state and writing.
    try {
      const write = async () => {
        const stored = input.remember && input.kind === 'secret' ? await sealForLocal(valueKey(id, rev), value!, input.name) : value
        await into.set({ [valueKey(id, rev)]: stored, [metaKey(id, rev)]: meta })
      }
      // Remembered records are what a conversion reads, so they are written under its lock.
      await (input.remember ? protectedWrite(write) : write())
    } catch (e) {
      await loadVault().catch(() => {})
      throw e
    }
    // Cleanup needs no lock: records are immutable and re-read here. A conversion running meanwhile
    // can write back only a value (never its metadata), which its sweep removes as an orphan.
    const left = await removeOlder(id, meta)
    // Only a complete remembered record could come back after a restart; a leftover value without
    // metadata never becomes an entry again.
    if (!input.remember && left.some(r => r.remember && r.updatedAt >= 0)) {
      await into.remove([metaKey(id, rev), valueKey(id, rev)]).catch(() => {})
      await loadVault().catch(() => {})
      throw new Error(`${input.name} could not be removed from this device, so it is still remembered. Nothing changed. Try again.`)
    }
    await loadVault()
    return meta
  })
}

// Every record goes, remembered ones first: if one cannot be removed, the entry is not reported as
// removed (and the session copy, if any, stays the current one rather than an older remembered one).
export function removeEntry(id: string) {
  return exclusive(async () => {
    const records = (await readRecords()).filter(r => r.id === id)
    for (const r of records) if (r.kind === 'secret') await retire(r)
    const left = await removeOlder(id, null)
    await loadVault()
    if (left.some(r => r.updatedAt >= 0)) throw new Error('The entry could not be removed completely. Try again.')
  })
}

async function retire(e: VaultEntry) {
  const v = await valueOf(e).catch(() => undefined)
  if (!v) return
  const list = ((await session().get(RETIRED))[RETIRED] as string[] | undefined) ?? []
  if (!list.includes(v)) await session().set({ [RETIRED]: [...list, v].slice(-MAX_RETIRED) }).catch(() => {})
}

// An Env value, to show in its editor. Secrets are never read back into the UI.
export async function envValue(id: string) {
  const e = (await readEntries()).find(x => x.id === id)
  if (!e || e.kind !== 'env') return undefined
  return valueOf(e)
}

// The current value of an entry by name, read from storage at the moment it is needed, so a value
// changed or removed in another window is never used stale.
// Two panels can each add the same name at once (each checked before the other wrote). Such a name is
// never typed: the user renames or removes one, and the list shows both as duplicates.
export class AmbiguousEntry extends Error {}
export const duplicates = (list = entries.value) => new Set(list.filter(e => list.some(x => x.name === e.name && x.id !== e.id)).map(e => e.name))

export async function resolveEntry(name: string): Promise<{ entry: VaultEntry, value: string } | null> {
  const all = (await readEntries()).filter(x => x.name === name)
  if (all.length > 1) throw new AmbiguousEntry(`There are two vault entries named ${name}. Nothing was done. Rename or remove one in Settings → Vault.`)
  const e = all[0]
  if (!e) return null
  const value = await valueOf(e)
  return value !== undefined ? { entry: e, value } : null
}

// Every secret value, for redaction: anything that reaches the model, the screen or storage is
// scrubbed of these. Read fresh each time, so a replaced or removed secret is still covered for
// the call that is filtering (callers keep the values they filtered against).
// Every stored secret value counts, including older records a failed cleanup left behind.
export async function secretValues(): Promise<string[]> {
  const out: string[] = [...(((await session().get(RETIRED))[RETIRED] as string[] | undefined) ?? [])]
  for (const r of await readRecords()) {
    if (r.kind !== 'secret') continue
    const k = valueKey(r.id, r.rev)
    let v = (await r.where.get(k))[k]
    // A sealed value while locked cannot be typed, so it cannot newly reach a page; values typed
    // before a lock were kept for redaction by lockNow.
    if (v !== undefined && typeof v !== 'string') v = (await openFromLocal(k, v)).value
    if (typeof v === 'string' && v.length && !out.includes(v)) out.push(v)
  }
  return out
}

// Keep values for redaction for the rest of this browser session (session storage only).
export async function retainForRedaction(values: string[]) {
  const list = ((await session().get(RETIRED))[RETIRED] as string[] | undefined) ?? []
  const next = [...list, ...values.filter(v => v && !list.includes(v))].slice(-MAX_RETIRED)
  if (next.length !== list.length) await session().set({ [RETIRED]: next })
}
