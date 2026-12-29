// The vault: named values the agent can type into pages on any site, like a personal .env. One
// namespace per Chrome profile, shared by every site, chat, window and permission mode.
//
//   Env     readable. Shown in Settings, may appear in chats and exports. {{env:NAME}} can sit
//           inside ordinary text.
//   Secret  write-only. Never shown again after saving, never sent to the model, never returned by
//           a tool. {{vault:NAME}} must be the whole text typed into a field.
//
// Storage, one key per record (store.ts), metadata and value always in the same area:
//   vault:<id>     { id, name, kind, remember }
//   vaultval:<id>  the value
// Remembered entries live in local storage, the rest in session storage (gone when Chrome closes).
// An entry counts only when both keys are in the same area, so a half-finished move or removal
// never shows a stale copy. The panel keeps metadata in memory; values are read from storage only
// when they are needed (an Env value for its editor, a value at the moment it is typed).
import { ref } from 'vue'
import { area, getAll, session } from './store.ts'
import { exclusive } from './saves.ts'

export type VaultKind = 'env' | 'secret'
// updatedAt changes on every save: an approved action that types an entry is refused if the entry
// changed after it was approved.
export interface VaultEntry { id: string, name: string, kind: VaultKind, remember: boolean, updatedAt: number }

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
const metaKey = (id: string) => `vault:${id}`
const valueKey = (id: string) => `vaultval:${id}`
const where = (remember: boolean) => remember ? area() : session()

export const placeholder = (e: Pick<VaultEntry, 'name' | 'kind'>) => e.kind === 'secret' ? `{{vault:${e.name}}}` : `{{env:${e.name}}}`

// Both areas, metadata paired with a value in the same area. If an entry is in both (a move whose
// cleanup failed), the newer write wins and the older copy is dropped on the next change.
async function readEntries(): Promise<VaultEntry[]> {
  const found = new Map<string, VaultEntry>()
  for (const a of [area(), session()]) {
    const metas = await getAll<VaultEntry>('vault:', a)
    if (!metas.size) continue
    const values = await a.get([...metas.keys()].map(valueKey))
    for (const [id, m] of metas) {
      if (!(valueKey(id) in values) || !m || !NAME.test(m.name)) continue
      const e: VaultEntry = { id, name: m.name, kind: m.kind === 'env' ? 'env' : 'secret', remember: a === area(), updatedAt: Number(m.updatedAt) || 0 }
      const other = found.get(id)
      if (!other || e.updatedAt > other.updatedAt) found.set(id, e)
    }
  }
  // Keep the order entries were shown in; new ones sort by name.
  const before = entries.value.map(e => e.id)
  return [...found.values()].sort((x, y) => (before.indexOf(x.id) + 1 || 1e9) - (before.indexOf(y.id) + 1 || 1e9) || x.name.localeCompare(y.name))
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
// Written value first, then metadata, in the target area; only then is a copy in the other area
// removed. A failure leaves the old entry as it was (a new value written in the same area is
// restored), never a name pointing at a missing or wrong value.
export function saveEntry(input: { id?: string, name: string, kind: VaultKind, remember: boolean, value?: string }) {
  return exclusive(async () => {
    const current = await readEntries()
    const old = input.id ? current.find(e => e.id === input.id) : undefined
    if (input.id && !old) throw new Error('This entry was removed in another window.')
    const invalid = validate({ ...input, value: input.value ?? (old ? undefined : '') }, current)
    if (invalid) throw new Error(invalid)
    if (old && old.kind !== input.kind) throw new Error('An entry keeps its kind. Remove it and add a new one instead.')
    const id = old?.id ?? crypto.randomUUID()
    const into = where(input.remember)
    let value = input.value
    if (value === undefined) {
      const from = where(old!.remember)
      value = (await from.get(valueKey(id)))[valueKey(id)] as string | undefined
      if (typeof value !== 'string') throw new Error('The stored value is missing. Replace it with a new one.')
    }
    const meta: VaultEntry = { id, name: input.name, kind: input.kind, remember: input.remember, updatedAt: Math.max(Date.now(), (old?.updatedAt ?? 0) + 1) }
    if (old?.kind === 'secret' && input.value !== undefined) await retire(old)
    // Value and metadata in one set call, which chrome.storage applies whole: two windows saving the
    // same entry at once leave one save's name and value, never one's name with the other's value.
    try {
      await into.set({ [valueKey(id)]: value, [metaKey(id)]: meta })
    } catch (e) {
      await loadVault().catch(() => {})
      throw e
    }
    // The copy in the other area: the moved-from one, or a stale one an earlier failed cleanup left.
    await where(!input.remember).remove([metaKey(id), valueKey(id)]).catch(() => {})
    await loadVault()
    return meta
  })
}

// Metadata first, so the name stops resolving at once; the value after. A leftover value nothing
// points at is never listed or used.
export function removeEntry(id: string) {
  return exclusive(async () => {
    const old = (await readEntries()).find(e => e.id === id)
    if (old?.kind === 'secret') await retire(old)
    for (const a of [area(), session()]) await a.remove(metaKey(id))
    for (const a of [area(), session()]) await a.remove(valueKey(id)).catch(() => {})
    await loadVault()
  })
}

async function retire(e: VaultEntry) {
  const v = (await where(e.remember).get(valueKey(e.id)))[valueKey(e.id)]
  if (typeof v !== 'string' || !v) return
  const list = ((await session().get(RETIRED))[RETIRED] as string[] | undefined) ?? []
  if (!list.includes(v)) await session().set({ [RETIRED]: [...list, v].slice(-MAX_RETIRED) }).catch(() => {})
}

// An Env value, to show in its editor. Secrets are never read back into the UI.
export async function envValue(id: string) {
  const e = (await readEntries()).find(x => x.id === id)
  if (!e || e.kind !== 'env') return undefined
  return (await where(e.remember).get(valueKey(id)))[valueKey(id)] as string | undefined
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
  const value = (await where(e.remember).get(valueKey(e.id)))[valueKey(e.id)]
  return typeof value === 'string' ? { entry: e, value } : null
}

// Every secret value, for redaction: anything that reaches the model, the screen or storage is
// scrubbed of these. Read fresh each time, so a replaced or removed secret is still covered for
// the call that is filtering (callers keep the values they filtered against).
export async function secretValues(): Promise<string[]> {
  const out: string[] = [...(((await session().get(RETIRED))[RETIRED] as string[] | undefined) ?? [])]
  for (const e of await readEntries()) {
    if (e.kind !== 'secret') continue
    const v = (await where(e.remember).get(valueKey(e.id)))[valueKey(e.id)]
    if (typeof v === 'string' && v.length) out.push(v)
  }
  return out
}
