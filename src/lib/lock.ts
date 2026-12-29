// Passphrase protection: Web Crypto only, no dependency. This module is the format and the keys;
// which records are protected, conversion and the lock state across panels build on it.
//
//   lock:config   { format, version, kdf: { name, hash, iterations, salt }, verifier }   local
//   lock:unlocked { version, key }                                                     session
//
// - The passphrase is never stored. PBKDF2-SHA-256 turns it into an AES-GCM-256 key. The salt is
//   random per install and replaced on every change of passphrase (a new `version`).
// - Every protected record is { v: FORMAT, k: version, iv, ct }: a fresh random 96-bit IV per write,
//   and the record's own storage key, the format and the key version as additional authenticated
//   data, so a record moved to another key, replayed under another version or altered fails to
//   decrypt instead of being read as something else.
// - The verifier is a fixed text encrypted like a record, under its own name: a wrong passphrase
//   is told apart without touching any record.
// - Unlocking keeps the raw key in session storage (trusted extension contexts only, cleared when
//   Chrome closes), tagged with its version, so every panel shares one unlock and a key from an
//   older passphrase is never used.

export const FORMAT = 1
// OWASP's 2023 recommendation for PBKDF2-HMAC-SHA256. Stored with the format, so it can be raised
// later without breaking existing installs.
export const ITERATIONS = 600_000
const VERIFIER_NAME = 'lock:verifier'
const VERIFIER_TEXT = 'chrome-agent lock verifier v1'

export interface LockConfig {
  format: number
  version: number
  kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: number, salt: string }
  verifier: Sealed
  // Chat history (revisions, titles, drafts) sealed too. Off unless the user turns it on.
  chats?: boolean
}
export interface Sealed { v: number, k: number, iv: string, ct: string }
export interface Unlocked { version: number, key: CryptoKey }

const enc = new TextEncoder()
const dec = new TextDecoder()
function b64(b: ArrayBuffer | Uint8Array) {
  const bytes = b instanceof Uint8Array ? b : new Uint8Array(b)
  let s = ''
  // In chunks: spreading a large record into one call overflows the stack.
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}
const unb64 = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0))
const aad = (name: string, version: number) => enc.encode(`${FORMAT}\u0000${version}\u0000${name}`)

export class WrongPassphrase extends Error { constructor() { super('That passphrase is not right.') } }
export class Unreadable extends Error {}

export async function deriveKey(passphrase: string, kdf: LockConfig['kdf']): Promise<CryptoKey> {
  if (!passphrase) throw new Error('Enter a passphrase.')
  const base = await crypto.subtle.importKey('raw', enc.encode(passphrase), 'PBKDF2', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: kdf.hash, iterations: kdf.iterations, salt: unb64(kdf.salt) },
    base, { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']
  )
}

export async function seal(u: Unlocked, name: string, value: unknown): Promise<Sealed> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(name, u.version) }, u.key, enc.encode(JSON.stringify(value)))
  return { v: FORMAT, k: u.version, iv: b64(iv), ct: b64(ct) }
}

export const isSealed = (x: unknown): x is Sealed =>
  !!x && typeof x === 'object' && (x as Sealed).v === FORMAT && typeof (x as Sealed).k === 'number' && typeof (x as Sealed).iv === 'string' && typeof (x as Sealed).ct === 'string'

// Throws Unreadable for a record of another version, an unknown format, or one that fails
// authentication (altered, or stored under another key). Never returns a default in its place.
export async function open<T = unknown>(u: Unlocked, name: string, sealed: unknown): Promise<T> {
  if (!isSealed(sealed)) throw new Unreadable(`${name} is not a protected record this version can read.`)
  if (sealed.k !== u.version) throw new Unreadable(`${name} was protected with a different passphrase version.`)
  try {
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(sealed.iv), additionalData: aad(name, u.version) }, u.key, unb64(sealed.ct))
    return JSON.parse(dec.decode(pt)) as T
  } catch {
    throw new Unreadable(`${name} could not be decrypted: it was changed or damaged.`)
  }
}

// A new configuration for a passphrase: fresh salt, the next version, and its verifier.
// `iterations` is lowered only by tests; the stored configuration always carries the count used.
export async function createConfig(passphrase: string, previousVersion = 0, iterations = ITERATIONS): Promise<{ config: LockConfig, unlocked: Unlocked }> {
  const kdf = { name: 'PBKDF2' as const, hash: 'SHA-256' as const, iterations, salt: b64(crypto.getRandomValues(new Uint8Array(16))) }
  const version = previousVersion + 1
  const unlocked = { version, key: await deriveKey(passphrase, kdf) }
  return { config: { format: FORMAT, version, kdf, verifier: await seal(unlocked, VERIFIER_NAME, VERIFIER_TEXT) }, unlocked }
}

// Check a passphrase against a configuration. WrongPassphrase when the verifier does not open.
export async function unlockWith(passphrase: string, config: LockConfig): Promise<Unlocked> {
  if (config.format !== FORMAT) throw new Unreadable('This lock was made by a newer version of Chrome Agent.')
  const unlocked = { version: config.version, key: await deriveKey(passphrase, config.kdf) }
  try {
    if (await open(unlocked, VERIFIER_NAME, config.verifier) !== VERIFIER_TEXT) throw new WrongPassphrase()
  } catch (e) {
    if (e instanceof Unreadable) throw new WrongPassphrase()
    throw e
  }
  return unlocked
}

// The unlock shared by panels: the raw key, serialized for chrome.storage.session.
export async function exportUnlocked(u: Unlocked) {
  return { version: u.version, key: b64(await crypto.subtle.exportKey('raw', u.key)) }
}
export async function importUnlocked(saved: unknown, config: LockConfig | null): Promise<Unlocked | null> {
  const s = saved as { version?: unknown, key?: unknown } | null
  if (!config || !s || s.version !== config.version || typeof s.key !== 'string') return null
  const key = await crypto.subtle.importKey('raw', unb64(s.key), { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt'])
  const u = { version: config.version, key }
  // A stored key that does not open this configuration's verifier is not used.
  try { await open(u, VERIFIER_NAME, config.verifier) } catch { return null }
  return u
}
