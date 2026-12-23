import { ref, toRaw } from 'vue'
import { forgetMcpConnections, type McpServer } from './mcp.ts'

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
export const loaded = ref(false)

export async function loadSettings() {
  const local = await chrome.storage.local.get(['settings', 'keys'])
  const session = await chrome.storage.session.get('keys')
  settings.value = { ...DEFAULTS, ...(local.settings ?? {}) }
  keys.value = { ...(local.keys ?? {}), ...(session.keys ?? {}) }
  loaded.value = true
}

// Keep every open panel (one per window) in step: when another panel saves, take its
// permissions and MCP servers, so a removed permission is not saved back from a stale copy.
// This panel's own writes are recognised and skipped: their change events can arrive late.
const ownWrites: string[] = []
// Storage may hand back keys in another order, so compare with sorted keys.
const canonical = (v: unknown): string => JSON.stringify(v, (_k, x) =>
  x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x)
// Keys and tokens live in local and session storage; re-read both so a server's URL and its
// token always change together.
async function readKeys() {
  const local = await chrome.storage.local.get('keys')
  const session = await chrome.storage.session.get('keys')
  return { ...(local.keys ?? {}), ...(session.keys ?? {}) } as Record<string, string>
}
if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener(async (changes, area) => {
    if (!loaded.value) return
    if (changes.keys && (area === 'local' || area === 'session')) {
      keys.value = await readKeys()
      forgetMcpConnections()
    }
    const next = changes.settings?.newValue as Partial<Settings> | undefined
    if (area !== 'local' || !next) return
    const i = ownWrites.indexOf(canonical(next))
    if (i >= 0) { ownWrites.splice(0, i + 1); return }
    settings.value.allowedTools = next.allowedTools ?? []
    settings.value.permissionMode = next.permissionMode ?? 'auto'
    if (next.mcpServers) {
      // Take the matching tokens first, then the servers, and drop open sessions.
      keys.value = await readKeys()
      settings.value.mcpServers = next.mcpServers
      forgetMcpConnections()
    }
  })
}

export async function saveSettings() {
  const value = structuredClone(toRaw(settings.value))
  ownWrites.push(canonical(value))
  if (ownWrites.length > 20) ownWrites.shift()
  await chrome.storage.local.set({ settings: value })
}

// Provider API keys and MCP server tokens share one store, keyed by their (random) id.
export async function saveKey(provider: { id: string, remember: boolean }, key: string) {
  keys.value = { ...keys.value, [provider.id]: key }
  const local: Record<string, string> = ((await chrome.storage.local.get('keys')).keys ?? {}) as Record<string, string>
  const session: Record<string, string> = ((await chrome.storage.session.get('keys')).keys ?? {}) as Record<string, string>
  delete local[provider.id]
  delete session[provider.id]
  if (key) (provider.remember ? local : session)[provider.id] = key
  await chrome.storage.local.set({ keys: local })
  await chrome.storage.session.set({ keys: session })
}

export async function removeProvider(id: string) {
  settings.value.providers = settings.value.providers.filter(p => p.id !== id)
  if (settings.value.providerId === id) {
    settings.value.providerId = settings.value.providers[0]?.id ?? null
    settings.value.model = null
  }
  await chrome.storage.local.remove(`models:${id}`)
  await forgetKey(id)
  await saveSettings()
}

export async function saveMcpServer(server: McpServer, token: string) {
  settings.value.mcpServers = [...settings.value.mcpServers.filter(s => s.id !== server.id), server]
  await saveKey(server, token)
  await saveSettings()
  forgetMcpConnections()
}

export async function removeMcpServer(id: string) {
  settings.value.mcpServers = settings.value.mcpServers.filter(s => s.id !== id)
  await forgetKey(id)
  await saveSettings()
  forgetMcpConnections()
}

async function forgetKey(id: string) {
  const { [id]: _, ...rest } = keys.value
  keys.value = rest
  for (const area of [chrome.storage.local, chrome.storage.session]) {
    const stored: Record<string, string> = ((await area.get('keys')).keys ?? {}) as Record<string, string>
    delete stored[id]
    await area.set({ keys: stored })
  }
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
  const list = await listModels(provider.baseUrl, keys.value[provider.id] ?? '')
  models.value = { ...models.value, [provider.id]: list }
  await chrome.storage.local.set({ [cacheKey]: list })
  return list
}
