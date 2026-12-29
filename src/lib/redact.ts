// Keeping vault secrets out of everything the model, the screen and storage see. A secret is typed
// into a page by trusted extension code (input.ts) and never passes through the model: its tool
// input carries {{vault:NAME}}. What comes back can still contain it (the field's value when the
// page is read again, a page or server echoing it, an error), so every tool result, every message
// sent to the provider, every saved chat and every export is scrubbed of the current secret values.
//
// Filtering cannot make a value secret from the site it was typed into: that site can read, keep or
// transform it. This removes literal copies from the agent's own channels.
import { ref } from 'vue'
import { MIN_SECRET, secretValues } from './vault.ts'

export const MASK = '[secret removed]'

// Values seen this panel session, kept after an entry is replaced or removed, so a page that still
// shows an old value is scrubbed too.
const seen = new Set<string>()

// The latest list, for scrubbing what is on screen synchronously (rendering cannot wait). It is
// refreshed on every vault change in any panel. It lives only in this panel's memory and is never
// put in reactive state, which devtools and error reports can show.
let cached: string[] = []
export async function currentSecrets(): Promise<string[]> {
  for (const v of await secretValues()) if (v.length >= MIN_SECRET) seen.add(v)
  // Longest first, so a secret that contains another is removed whole.
  cached = [...seen].sort((a, b) => b.length - a.length)
  version.value++
  return cached
}
export const knownSecrets = () => cached
// Bumped when the list changes, so what is rendered from it is computed again.
export const version = ref(0)
if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener(changes => {
    if (Object.keys(changes).some(k => /^vault(val|retired)?:/.test(k))) currentSecrets().catch(() => {})
  })
  currentSecrets().catch(() => {})
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// The forms a value takes in text: as typed, JSON-escaped (inside a serialized result) and
// URL-encoded (in a link or address).
function variants(v: string) {
  const out = new Set([v, JSON.stringify(v).slice(1, -1), encodeURIComponent(v)])
  try { out.add(encodeURIComponent(v).replace(/%20/g, '+')) } catch { /* keep the rest */ }
  return [...out].filter(x => x.length >= MIN_SECRET)
}

// Page addresses that held a secret (a site echoing a typed value into its URL). The model gets an
// opaque reference in their place; the exact address stays here, in this panel's memory, for
// trusted code. A tool call naming the reference is resolved back to the exact address and then
// checked against the tab like any other, so navigation protection is unchanged.
const REF = 'https://redacted.invalid/page/'
const pages = new Map<string, string>()
const refOf = new Map<string, string>()
function pageRef(url: string) {
  let ref = refOf.get(url)
  if (!ref) {
    ref = `${REF}${crypto.randomUUID()}`
    refOf.set(url, ref)
    pages.set(ref, url)
  }
  return ref
}
// The exact address a tool argument means: a reference resolves to the page it stands for. An
// unknown reference resolves to itself, which matches no tab, so the action is refused.
export const exactUrl = (url: string) => pages.get(url.split('#')[0]!) ?? url
const ADDRESS = /\bhttps?:\/\/[^\s"'<>)\]]+/g

export function scrubText(text: string, secrets: string[]): string {
  if (!secrets.length || !text) return text
  // An address that holds a secret becomes its reference whole, never a masked copy of itself.
  let out = text.replace(ADDRESS, url => containsSecret(url, secrets) ? pageRef(url) : url)
  for (const v of secrets) for (const form of variants(v)) if (out.includes(form)) out = out.replace(new RegExp(escape(form), 'g'), MASK)
  return out
}

export const containsSecret = (text: string, secrets: string[]) => secrets.some(v => variants(v).some(f => text.includes(f)))

// Any JSON-like value: strings are scrubbed wherever they are, keys included.
export function scrub<T>(value: T, secrets: string[]): T {
  if (!secrets.length) return value
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return scrubText(v, secrets)
    if (Array.isArray(v)) return v.map(walk)
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [scrubText(k, secrets), walk(x)]))
    return v
  }
  return walk(value) as T
}

export async function scrubNow<T>(value: T): Promise<T> {
  return scrub(value, await currentSecrets())
}
