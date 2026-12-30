import { reactive } from 'vue'
import type { UIMessage } from 'ai'

// Writes can fail even with unlimitedStorage (disk full, profile errors). Nothing is dropped
// silently: each failed record is listed here until its latest write succeeds, the panel shows
// it with Retry, and unsaved chats and drafts are kept in memory meanwhile.

export type SaveKind = 'chat' | 'draft' | 'chats' | 'settings' | 'credentials' | 'models'

export interface Failure {
  id: string
  kind: SaveKind
  // What the user recognises: a chat title, "Permission mode", a provider name.
  label: string
  chatId?: string
  // Saved from an open editor: the editor's own Save retries it with the latest edit, so the banner
  // does not replay this older one.
  editor?: boolean
  full: boolean
  // Refused because chat history is locked: written after unlock (retryUnsaved), not a failure to
  // report in the banner.
  locked?: boolean
  retry: () => Promise<boolean>
}

export const failures = reactive(new Map<string, Failure>())
const latest = new Map<string, number>()

// Classify without keeping the message: storage errors can quote the data being written.
export function storageFull(e: unknown) {
  const text = String((e as Error)?.message ?? e)
  // Chrome reports capacity as QUOTA_BYTES or QuotaExceededError; the OS as no space / disk full.
  return /quota|no space|disk (is )?full|insufficient (disk )?space/i.test(text)
}

// Run one write for a record. Only the outcome of the record's latest write decides whether its
// warning shows, so an older write finishing late can neither clear nor raise it.
export async function track(id: string, info: Omit<Failure, 'id' | 'full' | 'retry' | 'locked'>, write: () => Promise<void>): Promise<boolean> {
  const n = (latest.get(id) ?? 0) + 1
  latest.set(id, n)
  try {
    await write()
    if (latest.get(id) === n) failures.delete(id)
    return true
  } catch (e) {
    const locked = /protected by your passphrase/.test(String((e as Error)?.message ?? ''))
    if (!locked) console.error(`Chrome Agent: could not save ${info.kind}${storageFull(e) ? ' (storage full)' : ''}`)
    if (latest.get(id) === n) failures.set(id, { ...info, id, full: storageFull(e), locked, retry: () => track(id, info, write) })
    return false
  }
}

export function forget(id: string) {
  failures.delete(id)
  latest.delete(id)
}

// One writer at a time in this panel, in order, so a late retry cannot overwrite a newer edit.
// Each write re-reads what it changes (the chat index, settings) inside its turn, which keeps
// another panel's changes. A Web Lock shared by all panels was tried and dropped: one stalled
// page froze every other panel's saves.
let queue: Promise<unknown> = Promise.resolve()
export function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn)
  queue = run.catch(() => {})
  return run
}

// The few writes that also need the cross-window protection lock (remembered credentials and vault
// secrets, see unlock.ts) take it first and only then join this panel's queue. Waiting for the lock
// happens outside the queue, so a draft or chat save queued meanwhile never waits behind it; once
// in the queue, the write holds the lock for its own short turn only.
export function exclusiveWith<T>(lock: (inner: () => Promise<T>) => Promise<T>, fn: () => Promise<T>): Promise<T> {
  return lock(() => exclusive(fn))
}

// After an unlock (or the passphrase being removed): write again what was refused while locked.
// This only saves what is in memory; nothing is sent to a model. Editor saves are left to their
// editor's Save.
// Only saves deferred because history was locked are replayed; any other failure (a delete, a
// full disk) keeps its banner and is retried only when the user presses Retry.
export async function retryUnsaved() {
  for (const f of [...failures.values()]) {
    if (f.locked && !f.editor) await f.retry()
  }
}

// Unsaved work, kept in memory while its save is failing, so switching chats or opening Settings
// does not lose it. Closing the panel does.
export const unsavedChats = new Map<string, UIMessage[]>()
export const unsavedDrafts = new Map<string, string>()
