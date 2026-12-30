// Turning passphrase protection on, changing it and turning it off (lock.ts has the format).
//
// What is protected: every remembered secret in local storage. That is each provider key and MCP
// token (cred:<id>) and the value of each remembered vault Secret (vaultval:<id>:<rev>). Env values,
// names, settings and session-only records stay readable (session storage is cleared when Chrome
// closes); chats are a separate option.
//
// A conversion is restart-safe because its switch is one chrome.storage set call, which Chrome
// applies whole: the new lock:config and every converted record together. Before it, nothing has
// changed but the removal of copies nothing uses; after it, everything is in the new form. So an
// interruption, a full disk or a restart leaves either the last consistent state or the new one,
// never a mix, and no plaintext backup is ever written.
//
// Every persistent copy is accounted for first. Older vault revisions an interrupted move or a
// failed cleanup left, values without metadata, metadata without values, and a remembered copy
// behind an entry that is now session only are removed before the switch; if they cannot be,
// nothing is switched. A record that cannot be read (a wrong key, altered, an unknown format)
// stops the conversion: it is never replaced by an empty default.
import { area, allKeys, migrate, session } from './store.ts'
import { FORMAT, isSealed, open, seal, Unreadable, type LockConfig, type Unlocked, exportUnlocked, importUnlocked } from './lock.ts'
import { NAME, readRecords } from './vault.ts'

export const CONFIG = 'lock:config'
export const UNLOCKED = 'lock:unlocked'
// Off: version 0, with the last version used, so a version number is never reused.
export interface OffConfig { format: number, version: 0, last: number }

// One conversion or protected write at a time across every panel. Held only for a write or a
// conversion, and waited on for at most `wait` ms, so a stalled panel cannot freeze the others
// (the reason a lock around every save was dropped).
const LOCK = 'chrome-agent-protect'
// The protection lock, one Web Lock shared by every window, in two modes. Every write of a
// protected or chat record holds it shared: such writes never wait for each other, across windows or
// in one. A conversion holds it exclusive: it waits for the writes in flight to land, and no write
// starts until it has switched and swept. Web Locks grants requests in order, so a conversion is
// not starved by a stream of writes, and a write queued behind a conversion waits at most `wait`.
// Order, everywhere: this lock first, then a panel's queue (saves.ts). A holder never requests it
// again, and a conversion never joins a panel's queue, so the two cannot deadlock.
async function withLock<T>(mode: LockMode, fn: () => Promise<T>, wait: number): Promise<T> {
  const locks = (globalThis.navigator as Navigator | undefined)?.locks
  if (!locks) return fn()
  try {
    return await locks.request(LOCK, { mode, signal: AbortSignal.timeout(wait) }, fn)
  } catch (e) {
    if ((e as Error).name === 'TimeoutError' || (e as Error).name === 'AbortError') throw new Error('Another window is changing passphrase protection. Try again in a moment.')
    throw e
  }
}
// A conversion: exclusive.
export const withProtectLock = <T>(fn: () => Promise<T>, wait = 10_000) => withLock('exclusive', fn, wait)
// A write of a protected or chat record: shared with other writes, never during a conversion.
export const withWriteLock = <T>(fn: () => Promise<T>, wait = 10_000) => withLock('shared', fn, wait)
// Background repair that must not wait: runs only if no conversion holds or waits for the lock.
export async function ifNoConversion<T>(fn: () => Promise<T>): Promise<T | undefined> {
  const locks = (globalThis.navigator as Navigator | undefined)?.locks
  if (!locks) return fn()
  return locks.request(LOCK, { mode: 'shared', ifAvailable: true }, lock => lock ? fn() : undefined)
}
// Repair that rewrites records other windows may write: runs only if nobody holds the lock at all.
export async function ifIdle<T>(fn: () => Promise<T>): Promise<T | undefined> {
  const locks = (globalThis.navigator as Navigator | undefined)?.locks
  if (!locks) return fn()
  return locks.request(LOCK, { mode: 'exclusive', ifAvailable: true }, lock => lock ? fn() : undefined)
}

export async function readConfig(): Promise<{ config: LockConfig | null, last: number }> {
  const raw = (await area().get(CONFIG))[CONFIG] as LockConfig | OffConfig | undefined
  if (!raw) return { config: null, last: 0 }
  if (raw.format !== FORMAT) throw new Unreadable('Passphrase protection was set up by a newer version of Chrome Agent.')
  if (raw.version === 0) return { config: null, last: (raw as OffConfig).last ?? 0 }
  return { config: raw as LockConfig, last: raw.version }
}

const parse = (k: string) => { const [, id = '', rev = ''] = k.split(':'); return { id, rev } }

// Chat records that hold content: revisions, renamed titles and drafts are sealed whole; a chat's
// pointer (meta:) keeps its revision, time and model readable for listing and only its automatic
// title is sealed, as the field `t` in place of `title`.
export const isChatKey = (k: string) => /^(chat|title|draft|meta):/.test(k)

// Local keys to convert: secrets (sealed whenever a passphrase is set) and chat records (sealed
// only with chat encryption), and local copies nothing uses (to remove).
export async function inventory() {
  const keys = await allKeys(area())
  const records = await readRecords()
  // Vault metadata that exists but cannot be read as an entry: kept as it is, its value protected
  // (never deleted, so nothing unreadable is replaced).
  const metaKeys = keys.filter(k => k.startsWith('vault:'))
  const metas = metaKeys.length ? await area().get(metaKeys) : {}
  const malformed = new Set(metaKeys.filter(k => { const m = metas[k] as { name?: unknown } | undefined; return !m || typeof m !== 'object' || typeof m.name !== 'string' || !NAME.test(m.name) }).map(k => k.slice('vault:'.length)))
  const current = new Map<string, (typeof records)[number]>()
  for (const r of records) current.set(r.id, r)
  const protect: string[] = keys.filter(k => k.startsWith('cred:'))
  const obsolete: string[] = []
  for (const k of keys) {
    if (!/^vault(val)?:/.test(k)) continue
    const { id, rev } = parse(k)
    if (malformed.has(rev ? `${id}:${rev}` : id)) { if (k.startsWith('vaultval:')) protect.push(k); continue }
    const c = current.get(id)
    const isCurrent = !!c && c.remember && c.rev === rev
    if (!isCurrent) obsolete.push(k)
    else if (k.startsWith('vaultval:') && c!.kind === 'secret') protect.push(k)
  }
  // Chats: every record of every chat that is not deleted. A deleted chat's leftovers are removed
  // (the listing would remove them anyway), so none stays behind in the old form.
  const deleted = new Set(keys.filter(k => k.startsWith('deleted:')).map(k => k.slice(8)))
  const chats: string[] = []
  for (const k of keys) {
    if (!isChatKey(k)) continue
    const id = k.split(':')[1] ?? ''
    if (deleted.has(id)) obsolete.push(k)
    else chats.push(k)
  }
  return { protect, chats, obsolete }
}

// A record in plain form, from what is stored, opened with `from` when sealed. `undefined` when it
// cannot be read (sealed with no key, another version, altered).
export async function plainOf(from: Unlocked | null, k: string, v: unknown): Promise<{ ok: true, value: unknown } | { ok: false }> {
  if (k.startsWith('meta:')) {
    const m = v as { t?: unknown } | null
    if (!m || typeof m !== 'object') return { ok: true, value: v }
    if (m.t === undefined) return { ok: true, value: v }
    if (!from || !isSealed(m.t)) return { ok: false }
    try { const { t, ...rest } = m as Record<string, unknown>; return { ok: true, value: { ...rest, title: await open(from, k, t) } } } catch { return { ok: false } }
  }
  if (!isSealed(v)) return { ok: true, value: v }
  if (!from) return { ok: false }
  try { return { ok: true, value: await open(from, k, v) } } catch { return { ok: false } }
}

// A record in the form `to` wants: sealed (meta: only its title) or plain.
export async function formOf(to: Unlocked | null, k: string, plain: unknown, sealIt: boolean): Promise<unknown> {
  if (!sealIt || !to) return plain
  if (k.startsWith('meta:')) {
    const { title, ...rest } = plain as Record<string, unknown>
    return title === undefined ? rest : { ...rest, t: await seal(to, k, title) }
  }
  return seal(to, k, plain)
}

// Whether a stored record is in the form wanted: sealed under `version`, or plain.
export function inForm(k: string, v: unknown, version: number, sealIt: boolean): boolean {
  if (k.startsWith('meta:')) {
    const t = (v as { t?: unknown } | null)?.t
    const title = (v as { title?: unknown } | null)?.title
    return sealIt ? (title === undefined && (t === undefined || (isSealed(t) && t.k === version))) : t === undefined
  }
  return sealIt ? isSealed(v) && v.k === version : !isSealed(v)
}

// JSON with object keys sorted, so a record compares equal whatever order its fields were written in.
const canonical = (v: unknown): string => JSON.stringify(v, (_, x) =>
  x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : x)

export class ChangedElsewhere extends Error {
  constructor() { super('Passphrase protection was changed in another window. Nothing was done.') }
}

// Convert from the active protection (`from`, null when off) to `to` (null turns it off). `to`'s
// config says whether chats are sealed too; a change of only that setting keeps the key.
export function convert(from: Unlocked | null, target: { config: LockConfig, unlocked: Unlocked } | null, wait?: number) {
  let to = target
  return withProtectLock(async () => {
    await migrate()
    const { config, last } = await readConfig()
    if ((config?.version ?? 0) !== (from?.version ?? 0)) throw new ChangedElsewhere()
    const sameKey = !!to && !!from && to.config.version === from.version
    if (to && !sameKey && to.config.version <= last) throw new Error('A new passphrase needs a newer version. Nothing was done.')
    // A new passphrase keeps the chat-encryption choice in force now, read under this lock: one
    // made in another window after this change began is never undone by it. Only the switch
    // itself (same key) sets it.
    if (to && !sameKey) to = { ...to, config: { ...to.config, chats: config?.chats || undefined } }
    const sealChats = !!to?.config.chats
    const version = to?.config.version ?? 0
    const wants = (k: string) => !!to && (!isChatKey(k) || sealChats)
    const { protect, chats, obsolete } = await inventory()
    const keys = [...protect, ...chats]
    const raw = keys.length ? await area().get(keys) : {}
    const next: Record<string, unknown> = {}
    let unreadable = 0
    for (const k of keys) {
      if (!(k in raw)) continue
      const v = raw[k]
      // Already in its intended form (plain, or sealed under the new version): nothing to write.
      // Every other record is converted in the switch below, so the switch alone leaves every
      // record in its intended form; the sweep after it is only for writes that raced. A plain
      // record that stays plain is never rewritten, so no older copy is put back.
      if (inForm(k, v, version, wants(k))) continue
      const p = await plainOf(from, k, v)
      if (!p.ok) { unreadable++; continue }
      // Secrets are strings; anything else in their place was not written by this extension.
      if (!isChatKey(k) && typeof p.value !== 'string') { unreadable++; continue }
      next[k] = await formOf(to?.unlocked ?? null, k, p.value, wants(k))
      // Checked before anything is switched: the new record opens to the same value.
      const back = await plainOf(to?.unlocked ?? null, k, next[k])
      if (!back.ok || canonical(back.value) !== canonical(p.value)) throw new Error('A record did not verify. Nothing was done.')
    }
    if (unreadable) throw new Unreadable(`${unreadable} protected ${unreadable === 1 ? 'record' : 'records'} could not be read. Nothing was changed.`)
    // Copies nothing uses go first: removing them changes nothing anyone sees.
    if (obsolete.length) await area().remove(obsolete)
    // The switch: every converted record and the new configuration in one call.
    const off: OffConfig = { format: FORMAT, version: 0, last: Math.max(last, config?.version ?? 0) }
    await area().set({ ...next, [CONFIG]: to ? to.config : off })
    // This window's unlock follows; other windows see the new version and ask again. The switch
    // above is already complete; if this write fails, this window is simply locked.
    let sessionFailed = false
    try {
      if (to) await session().set({ [UNLOCKED]: await exportUnlocked(to.unlocked) })
      else await session().remove(UNLOCKED)
    } catch { sessionFailed = true }
    // Read back and sweep: a write that landed between the inventory and the switch is put in the
    // new form, and a copy it removed but this wrote back is removed, until a pass finds nothing.
    for (let pass = 0; ; pass++) {
      const after = await inventory()
      const ks = [...after.protect, ...after.chats]
      const check = ks.length ? await area().get(ks) : {}
      const wrong = ks.filter(k => k in check && !inForm(k, check[k], version, wants(k)))
      if (!wrong.length && !after.obsolete.length) break
      if (pass === 3) throw new Error('Protection was changed, but some records could not be confirmed. Try again.')
      if (after.obsolete.length) await area().remove(after.obsolete)
      const fix: Record<string, unknown> = {}
      for (const k of wrong) {
        // A record in the old form, or already in the new one under a stale field layout.
        let p = await plainOf(from, k, check[k])
        if (!p.ok && to) p = await plainOf(to.unlocked, k, check[k])
        if (!p.ok) throw new Unreadable('A protected record could not be read. Try again.')
        fix[k] = await formOf(to?.unlocked ?? null, k, p.value, wants(k))
      }
      if (Object.keys(fix).length) await area().set(fix)
    }
    // Report what this window's state actually is now, not an assumption about the failed write.
    if (sessionFailed) {
      const { config: now } = await readConfig()
      const saved = (await session().get(UNLOCKED).catch(() => ({})) as Record<string, unknown>)[UNLOCKED]
      const unlockedNow = !!now && !!(await importUnlocked(saved, now).catch(() => null))
      // Nothing went wrong that anyone can see: the change is complete and the state is as intended.
      if (now ? unlockedNow : saved === undefined) return version
      throw new Error(!now
        ? 'Protection was removed, but an old unlock could not be cleared from this session. Close Chrome to clear it.'
        : 'Protection was changed, but this window could not stay unlocked. Unlock to continue.')
    }
    return version
  }, wait)
}

// Turn chat encryption on or off under the current passphrase (unlocked). Same key, same version:
// only chat records change form, in the same one-step switch.
export async function setChatEncryption(unlocked: Unlocked, on: boolean) {
  const { config } = await readConfig()
  if (!config) throw new Error('Set a passphrase first.')
  if (config.version !== unlocked.version) throw new ChangedElsewhere()
  return convert(unlocked, { config: { ...config, chats: on }, unlocked })
}
