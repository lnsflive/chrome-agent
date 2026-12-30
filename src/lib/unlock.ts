// The lock state every panel shares, and the storage boundary for remembered secrets.
//
// State: off (no passphrase), locked (a passphrase, and this browser session has not unlocked) or
// unlocked. It is read from lock:config (local) and lock:unlocked (session), and every panel
// follows a change made in another (unlock, lock, rotation) through storage events.
//
// Remembered secrets (provider keys and MCP tokens in cred:<id>, remembered vault Secret values)
// are written here: sealed when protection is on, refused while locked, so nothing is written in
// plaintext once a passphrase exists. Reads open them; a locked record reads as locked, never as a
// missing or empty value. Session-only records are never sealed: session storage is not persisted.
import { ref } from 'vue'
import { session } from './store.ts'
import { exportUnlocked, importUnlocked, isSealed, open, seal, unlockWith, type LockConfig, type Unlocked } from './lock.ts'
import { CONFIG, UNLOCKED, readConfig, withWriteLock } from './protect.ts'

export type LockState = 'off' | 'locked' | 'unlocked'
export const lockState = ref<LockState>('off')
// Whether chat history is sealed, as of the same read as lockState (both set together), so a watcher
// of lockState can decide without a second read that may already see a later state.
export const chatsSealedNow = ref(false)

export class Locked extends Error {
  constructor(what = 'This') { super(`${what} is protected by your passphrase. Unlock in Settings → Passphrase first.`) }
}

let current: { config: LockConfig | null, unlocked: Unlocked | null } = { config: null, unlocked: null }

// Read the state fresh: the configuration and this browser session's unlock.
export async function refreshLock() {
  const { config } = await readConfig()
  const unlocked = config ? await importUnlocked((await session().get(UNLOCKED))[UNLOCKED], config) : null
  current = { config, unlocked }
  chatsSealedNow.value = !!config?.chats
  lockState.value = !config ? 'off' : unlocked ? 'unlocked' : 'locked'
  return current
}

if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener(changes => {
    if (CONFIG in changes || UNLOCKED in changes) refreshLock().catch(() => {})
  })
}

export async function unlock(passphrase: string) {
  const { config } = await readConfig()
  if (!config) return
  const u = await unlockWith(passphrase, config)
  await session().set({ [UNLOCKED]: await exportUnlocked(u) })
  await refreshLock()
}

// Lock every panel: the shared unlock is removed and each panel drops what it opened. The secret
// values are kept for redaction for the rest of the session first (session storage only): a page
// can still show one typed before the lock.
export async function lockNow() {
  const { retainForRedaction, secretValues } = await import('./vault.ts')
  await retainForRedaction(await secretValues()).catch(() => {})
  await session().remove(UNLOCKED)
  await refreshLock()
}

// A value as stored for `key` in local storage: sealed when protection is on. Throws Locked while
// locked. Callers write the result in the same set call as anything paired with it.
export async function sealForLocal(key: string, value: string, what?: string): Promise<unknown> {
  const { config, unlocked } = await refreshLock()
  if (!config) return value
  if (!unlocked) throw new Locked(what)
  return seal(unlocked, key, value)
}

// A remembered value read from local storage. `locked: true` when it is sealed and this session is
// locked; a record that fails to open is reported as unreadable, never as a value.
// The state is read fresh unless the caller just did (`state`), so a lock in another window applies
// at once.
export async function openFromLocal(key: string, stored: unknown, state?: typeof current): Promise<{ value?: string, locked?: boolean, unreadable?: boolean }> {
  if (typeof stored === 'string') return { value: stored }
  if (!isSealed(stored)) return { unreadable: true }
  const st = state ?? await refreshLock()
  // Locked only while a passphrase is set and not unlocked. A record of another version, or a
  // sealed record with protection off, is damaged: reported, never waiting for an unlock that
  // cannot open it.
  if (st.config && !st.unlocked) return { locked: true }
  const unlocked = st.unlocked
  if (!unlocked || stored.k !== unlocked.version) return { unreadable: true }
  try { return { value: await open<string>(unlocked, key, stored) } } catch { return { unreadable: true } }
}

// A write of a remembered secret, or a removal of one, under the protection lock held shared
// (protect.ts): such writes never wait for each other, and never run while a conversion holds it
// exclusive, so a write lands wholly before a conversion reads, or after it switched and in the
// new form. Chrome releases the lock if a window closes mid-write; waiting behind a conversion is
// bounded by its timeout and fails with a clear error instead of writing in the old form.
export const protectedWrite = <T>(write: () => Promise<T>) => withWriteLock(write)

// Chat history is sealed too (an option of passphrase protection, off unless turned on).
export async function chatsSealed() {
  return !!(await readConfig()).config?.chats
}

export async function protectionOn() {
  return !!(await readConfig()).config
}
