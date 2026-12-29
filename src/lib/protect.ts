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
import { FORMAT, isSealed, open, seal, Unreadable, type LockConfig, type Unlocked, exportUnlocked } from './lock.ts'
import { NAME, readRecords } from './vault.ts'

export const CONFIG = 'lock:config'
export const UNLOCKED = 'lock:unlocked'
// Off: version 0, with the last version used, so a version number is never reused.
export interface OffConfig { format: number, version: 0, last: number }

// One conversion or protected write at a time across every panel. Held only for a write or a
// conversion, and waited on for at most `wait` ms, so a stalled panel cannot freeze the others
// (the reason a lock around every save was dropped).
const LOCK = 'chrome-agent-protect'
export async function withProtectLock<T>(fn: () => Promise<T>, wait = 10_000): Promise<T> {
  const locks = (globalThis.navigator as Navigator | undefined)?.locks
  if (!locks) return fn()
  try {
    return await locks.request(LOCK, { signal: AbortSignal.timeout(wait) }, fn)
  } catch (e) {
    if ((e as Error).name === 'TimeoutError' || (e as Error).name === 'AbortError') throw new Error('Another window is changing passphrase protection. Try again in a moment.')
    throw e
  }
}

export async function readConfig(): Promise<{ config: LockConfig | null, last: number }> {
  const raw = (await area().get(CONFIG))[CONFIG] as LockConfig | OffConfig | undefined
  if (!raw) return { config: null, last: 0 }
  if (raw.format !== FORMAT) throw new Unreadable('Passphrase protection was set up by a newer version of Chrome Agent.')
  if (raw.version === 0) return { config: null, last: (raw as OffConfig).last ?? 0 }
  return { config: raw as LockConfig, last: raw.version }
}

const parse = (k: string) => { const [, id = '', rev = ''] = k.split(':'); return { id, rev } }

// Local keys that hold a secret (to convert) and local copies nothing uses (to remove).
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
  return { protect, obsolete }
}

export class ChangedElsewhere extends Error {
  constructor() { super('Passphrase protection was changed in another window. Nothing was done.') }
}

// Convert from the active protection (`from`, null when off) to `to` (null turns it off).
export function convert(from: Unlocked | null, to: { config: LockConfig, unlocked: Unlocked } | null) {
  return withProtectLock(async () => {
    await migrate()
    const { config, last } = await readConfig()
    if ((config?.version ?? 0) !== (from?.version ?? 0)) throw new ChangedElsewhere()
    if (to && to.config.version <= last) throw new Error('A new passphrase needs a newer version. Nothing was done.')
    const { protect, obsolete } = await inventory()
    const raw = protect.length ? await area().get(protect) : {}
    const next: Record<string, unknown> = {}
    let unreadable = 0
    for (const k of protect) {
      const v = raw[k]
      let plain: unknown
      if (isSealed(v)) {
        if (!from) { unreadable++; continue }
        try { plain = await open(from, k, v) } catch { unreadable++; continue }
      } else if (typeof v === 'string') plain = v
      else { unreadable++; continue }
      next[k] = to ? await seal(to.unlocked, k, plain) : plain
      // Checked before anything is switched: the new record opens to the same value.
      if (to && JSON.stringify(await open(to.unlocked, k, next[k])) !== JSON.stringify(plain)) throw new Error('A record did not verify. Nothing was done.')
    }
    if (unreadable) throw new Unreadable(`${unreadable} protected ${unreadable === 1 ? 'record' : 'records'} could not be read. Nothing was changed.`)
    // Copies nothing uses go first: removing them changes nothing anyone sees.
    if (obsolete.length) await area().remove(obsolete)
    // The switch.
    const off: OffConfig = { format: FORMAT, version: 0, last: Math.max(last, config?.version ?? 0) }
    await area().set({ ...next, [CONFIG]: to ? to.config : off })
    // This window's unlock follows; other windows see the new version and ask again.
    if (to) await session().set({ [UNLOCKED]: await exportUnlocked(to.unlocked) })
    else await session().remove(UNLOCKED)
    // Read back and sweep: a save in another window can land between the inventory and the switch
    // (records are immutable and every save uses a new key, so nothing newer was overwritten, but a
    // new record may be in the old form, or a copy it removed may have been written back). Those
    // are converted or removed, until a pass finds nothing.
    for (let pass = 0; ; pass++) {
      const after = await inventory()
      const check = after.protect.length ? await area().get(after.protect) : {}
      const wrong = after.protect.filter(k => to ? !(isSealed(check[k]) && check[k].k === to.config.version) : typeof check[k] !== 'string')
      if (!wrong.length && !after.obsolete.length) break
      if (pass === 3) throw new Error('Protection was changed, but some records could not be confirmed. Try again.')
      if (after.obsolete.length) await area().remove(after.obsolete)
      const fix: Record<string, unknown> = {}
      for (const k of wrong) {
        const v = check[k]
        const plain = typeof v === 'string' ? v : from && isSealed(v) ? await open(from, k, v).catch(() => undefined) : undefined
        if (plain === undefined) throw new Unreadable('A protected record could not be read. Try again.')
        fix[k] = to ? await seal(to.unlocked, k, plain) : plain
      }
      if (Object.keys(fix).length) await area().set(fix)
    }
    return to ? to.config.version : 0
  })
}
