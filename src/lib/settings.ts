import { ref, toRaw } from 'vue'
import { forgetMcpConnections, type McpServer } from './mcp.ts'
import { exclusive, exclusiveWith } from './saves.ts'
import { area, getAll, keysWith, migrate, session } from './store.ts'
import { Locked, openFromLocal, protectedWrite, refreshLock, sealForLocal } from './unlock.ts'

// Providers are any OpenAI-compatible endpoint: a LiteLLM-style gateway, api.openai.com, etc.
// Like magnet-to-qbit, a remembered key lives in chrome.storage.local (this Chrome profile);
// an unremembered one lives in chrome.storage.session and is gone when Chrome closes.
export interface Provider {
  id: string
  name: string
  baseUrl: string
  remember: boolean
}

export interface Settings {
  providers: Provider[]
  providerId: string | null
  model: string | null
  systemPrompt: string
  mcpServers: McpServer[]
  // Actions the user chose "Always allow" for; see permissions.ts.
  allowedTools: string[]
  // auto: actions run on their own and pause only when one looks unsafe; manual: every action
  // that can change something waits for Run; full: nothing waits. See permissions.ts.
  permissionMode: 'auto' | 'manual' | 'full'
}

const DEFAULTS: Settings = { providers: [], providerId: null, model: null, systemPrompt: '', mcpServers: [], allowedTools: [], permissionMode: 'auto' }

export const settings = ref<Settings>({ ...DEFAULTS })
export const keys = ref<Record<string, string>>({})
// Remembered credentials sealed by a passphrase this session has not unlocked: present, not usable.
export const lockedKeys = ref<Set<string>>(new Set())
// Stored credentials that could not be opened (damaged): never treated as empty.
export const unreadableKeys = ref<Set<string>>(new Set())
export const loaded = ref(false)

// Stored one key per field and per item (store.ts), so two panels changing different things never
// overwrite each other. Every panel reloads from storage when any of these keys change.
const PREFS = ['providerId', 'model', 'systemPrompt', 'permissionMode'] as const

async function readStored(): Promise<{ value: Settings, creds: Record<string, string>, locked: Set<string>, unreadable: Set<string> }> {
  const prefs = await getAll<unknown>('pref:')
  const providers = [...(await getAll<Provider>('provider:')).values()]
  const mcpServers = [...(await getAll<McpServer>('mcp:')).values()]
  const allowedTools = (await keysWith('allow:')).map(k => k.slice(6))
  const value: Settings = { ...DEFAULTS, providers, mcpServers, allowedTools }
  for (const f of PREFS) if (prefs.has(f)) (value as any)[f] = prefs.get(f)
  // Remembered first, then session, so an unremembered (newer) key wins if both exist mid-change.
  const creds: Record<string, string> = {}
  const locked = new Set<string>(), unreadable = new Set<string>()
  const state = await refreshLock()
  for (const [id, stored] of await getAll<unknown>('cred:')) {
    const o = await openFromLocal(`cred:${id}`, stored, state)
    if (o.value !== undefined) creds[id] = o.value
    else if (o.locked) locked.add(id)
    else unreadable.add(id)
  }
  for (const [id, v] of await getAll<string>('cred:', session())) if (typeof v === 'string') { creds[id] = v; locked.delete(id); unreadable.delete(id) }
  return { value, creds, locked, unreadable }
}

// The order items were added in, so the lists do not jump around on reload.
const byOrder = <T extends { id: string }>(list: T[], before: T[]) =>
  [...list].sort((a, b) => (before.findIndex(x => x.id === a.id) + 1 || 1e9) - (before.findIndex(x => x.id === b.id) + 1 || 1e9))

export async function loadSettings() {
  await migrate()
  await reload()
  loaded.value = true
}
async function reload() {
  const { value, creds, locked, unreadable } = await readStored()
  value.providers = byOrder(value.providers, settings.value.providers)
  value.mcpServers = byOrder(value.mcpServers, settings.value.mcpServers)
  settings.value = value
  keys.value = creds
  lockedKeys.value = locked
  unreadableKeys.value = unreadable
}

const watched = /^(pref|provider|mcp|allow|cred|lock):/
if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener(changes => {
    if (!loaded.value || !Object.keys(changes).some(k => watched.test(k))) return
    if (Object.keys(changes).some(k => /^(mcp|cred|lock):/.test(k))) forgetMcpConnections()
    // Queued behind this panel's own writes: a reload that read storage while a save was half done
    // (its key written, its item not yet) would replace the in-memory list with the older one, and
    // the next save, which writes the difference, would then delete the item it never saw.
    exclusive(reload).catch(() => {})
  })
}

// Write what differs between the in-memory settings and storage: changed fields and items set,
// removed items deleted. On failure the in-memory copy is reloaded, so the panel never shows a
// change that was not kept. Callers report the failure.
export const saveSettings = () => exclusive(writeSettings)
async function writeSettings() {
  // A plain copy: items kept from the reactive list are proxies, which structuredClone rejects
  // (toRaw only unwraps the top level). Settings are plain JSON.
  const want = JSON.parse(JSON.stringify(settings.value)) as Settings
  const { value: have } = await readStored()
  const set: Record<string, unknown> = {}
  const remove: string[] = []
  for (const f of PREFS) if (JSON.stringify(want[f]) !== JSON.stringify(have[f])) set[`pref:${f}`] = want[f]
  const items = <T extends { id: string }>(prefix: string, w: T[], h: T[]) => {
    for (const x of w) if (JSON.stringify(x) !== JSON.stringify(h.find(y => y.id === x.id))) set[`${prefix}${x.id}`] = x
    for (const y of h) if (!w.some(x => x.id === y.id)) remove.push(`${prefix}${y.id}`)
  }
  items('provider:', want.providers, have.providers)
  items('mcp:', want.mcpServers, have.mcpServers)
  for (const k of want.allowedTools) if (!have.allowedTools.includes(k)) set[`allow:${k}`] = 1
  for (const k of have.allowedTools) if (!want.allowedTools.includes(k)) remove.push(`allow:${k}`)
  try {
    if (Object.keys(set).length) await area().set(set)
    if (remove.length) await area().remove(remove)
  } catch (e) {
    await reload().catch(() => {})
    throw e
  }
}

// Provider API keys and MCP server tokens: one key per credential, in local storage when remembered
// and session storage otherwise, never in both.
// A remembered one is sealed while a passphrase is set, and refused while locked (unlock.ts).
async function writeKey(id: string, remember: boolean, key: string) {
  const [into, other] = remember ? [area(), session()] : [session(), area()]
  // Called only inside an operation that holds the protection lock (lockedOp), so a conversion
  // never writes back a key removed here or sees a half-written one.
  if (key) await into.set({ [`cred:${id}`]: remember ? await sealForLocal(`cred:${id}`, key, 'This key') : key })
  await other.remove(`cred:${id}`)
  if (!key) await into.remove(`cred:${id}`)
}
async function dropKey(id: string) {
  await area().remove(`cred:${id}`)
  await session().remove(`cred:${id}`)
}
// Credential changes: the protection lock first, then this panel's queue (saves.ts).
const lockedOp = <T>(fn: () => Promise<T>) => exclusiveWith<T>(protectedWrite, fn)

// Save a provider or MCP server with its key or token, under a fresh id: key first, then the item
// that points at it. If either write fails, storage still pairs the old endpoint with its old key
// (the new key is removed again). Only after both succeed are the old item's key and cache removed.
// A cleanup that fails afterwards leaves an orphan key nothing points at, never a wrong pairing.
async function saveWithKey<T extends { id: string, remember: boolean }>(item: T, key: string, apply: (next: T, oldId: string) => void) {
  return lockedOp(async () => {
    const oldId = item.id
    // An edit made while its stored key is locked would save it without the key.
    if (oldId && !key && lockedKeys.value.has(oldId)) throw new Locked('Its key')
    if (oldId && !key && unreadableKeys.value.has(oldId)) throw new Error('Its saved key could not be read. Enter it again to replace it.')
    const next = { ...item, id: crypto.randomUUID() }
    try {
      await writeKey(next.id, next.remember, key)
    } catch (e) {
      await dropKey(next.id).catch(() => {})
      throw e
    }
    apply(next, oldId)
    try {
      await writeSettings()
    } catch (e) {
      await dropKey(next.id).catch(() => {})
      throw e
    }
    keys.value = { ...Object.fromEntries(Object.entries(keys.value).filter(([k]) => k !== oldId)), [next.id]: key }
    if (oldId) {
      await dropKey(oldId).catch(() => {})
      await area().remove(`models:${oldId}`).catch(() => {})
      const { [oldId]: _, ...rest } = models.value
      models.value = rest
    }
    return next
  })
}

export function saveProvider(provider: Provider, key: string) {
  return saveWithKey(provider, key, (next, oldId) => {
    settings.value.providers = [...settings.value.providers.filter(p => p.id !== oldId), next]
    if (!settings.value.providerId || settings.value.providerId === oldId) settings.value.providerId = next.id
  })
}

export function saveMcpServer(server: McpServer, token: string) {
  return saveWithKey(server, token, (next, oldId) => {
    settings.value.mcpServers = [...settings.value.mcpServers.filter(s => s.id !== oldId), next]
  }).finally(forgetMcpConnections)
}

// Removal writes the settings first, so a failure leaves the item and its key in place; the key and
// model cache are then cleaned up best-effort.
export function removeProvider(id: string) {
  return lockedOp(async () => {
    settings.value.providers = settings.value.providers.filter(p => p.id !== id)
    if (settings.value.providerId === id) {
      settings.value.providerId = settings.value.providers[0]?.id ?? null
      settings.value.model = null
    }
    await writeSettings()
    const { [id]: _, ...rest } = keys.value
    keys.value = rest
    await dropKey(id).catch(() => {})
    await area().remove(`models:${id}`).catch(() => {})
  })
}

export function removeMcpServer(id: string) {
  return lockedOp(async () => {
    settings.value.mcpServers = settings.value.mcpServers.filter(s => s.id !== id)
    await writeSettings()
    const { [id]: _, ...rest } = keys.value
    keys.value = rest
    await dropKey(id).catch(() => {})
  }).finally(forgetMcpConnections)
}

// The credential for a provider or MCP server, for a request. Throws while it is locked or damaged,
// before anything is sent, so a request never goes out without the key it should carry.
export function usableKey(id: string) {
  if (lockedKeys.value.has(id)) throw new Locked('This key')
  if (unreadableKeys.value.has(id)) throw new Error('This key could not be read: it was changed or damaged. Enter it again in Settings.')
  return keys.value[id] ?? ''
}

export function normalizeBaseUrl(url: string) {
  return url.trim().replace(/\/+$/, '').replace(/\/(chat\/completions|models)$/, '')
}

// Models are discovered from the provider's /models endpoint, never typed in.
export interface ModelInfo {
  id: string
  contextWindow?: number
}

interface RawModel { id: string, mode?: string | null, max_input_tokens?: number }

// Gateways (LiteLLM) report a mode; plain OpenAI does not, so fall back to the id.
const NOT_CHAT = /embed|whisper|tts|dall-e|gpt-image|moderation|transcribe|realtime|audio|search|davinci|babbage|rerank|sora/i

export function isChatModel(m: RawModel) {
  if (m.mode !== undefined && m.mode !== null) return m.mode === 'chat' || m.mode === 'responses'
  return !NOT_CHAT.test(m.id)
}

export async function listModels(baseUrl: string, key: string): Promise<ModelInfo[]> {
  const res = await fetch(`${normalizeBaseUrl(baseUrl)}/models`, {
    headers: key ? { Authorization: `Bearer ${key}` } : {}
  })
  if (!res.ok) throw new Error(`${res.status} ${res.statusText || ''} ${(await res.text()).slice(0, 200)}`.trim())
  const body = await res.json()
  return ((body.data ?? []) as RawModel[])
    .filter(isChatModel)
    .map(m => ({ id: m.id, contextWindow: m.max_input_tokens }))
    .sort((a, b) => a.id.localeCompare(b.id))
}

// Discovered lists are cached per provider so the picker opens instantly; refresh re-fetches.
export const models = ref<Record<string, ModelInfo[]>>({})

export async function loadModels(provider: Provider, refresh = false) {
  const cacheKey = `models:${provider.id}`
  if (!refresh) {
    const cached = (await chrome.storage.local.get(cacheKey))[cacheKey] as ModelInfo[] | undefined
    if (cached) {
      models.value = { ...models.value, [provider.id]: cached }
      return cached
    }
  }
  const list = await listModels(provider.baseUrl, usableKey(provider.id))
  models.value = { ...models.value, [provider.id]: list }
  // The list is usable even if caching it fails; that is reported as a cache failure, not a
  // settings failure, and the next refresh tries again.
  await chrome.storage.local.set({ [cacheKey]: list }).catch(e => { throw Object.assign(new Error('cache'), { cache: true, cause: e }) })
  return list
}
