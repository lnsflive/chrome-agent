// Standing permissions for actions that otherwise wait for Run/Decline: "Always allow" on the
// confirm card remembers one tool on one MCP server (by URL) or one page action on one site
// (by origin). A server can also be set to allow all of its tools. Read-only tools never ask.
import { saveSettings, settings, type Settings } from './settings.ts'
import { getAll } from './store.ts'

export function mcpToolKey(serverUrl: string, tool: string) {
  return `mcp ${serverUrl} ${tool}`
}

// Keyed by origin, so an allowed action covers the whole site. Pages without a real origin
// (file:, data:, about:) all report "null", so those are keyed by their own address instead.
export function pageToolKey(pageUrl: string, tool: string) {
  let where = pageUrl.split('#')[0]!
  try {
    const u = new URL(pageUrl)
    if (u.origin !== 'null') where = u.origin
  } catch { /* keep the address */ }
  return `page ${where} ${tool}`
}

// For the Settings list: "add_note on https://example.com/mcp".
export function describeKey(key: string) {
  const [kind, where, ...tool] = key.split(' ')
  return { kind: kind === 'page' ? 'Page action' : 'MCP tool', tool: tool.join(' '), where: where ?? '' }
}

export const isAllowed = (key: string) => (settings.value.allowedTools ?? []).includes(key)

// What decides whether to skip a confirm card reads storage, not this panel's copy, so a
// permission removed in another window's panel is respected here at once.
export async function storedSettings(): Promise<Partial<Settings>> {
  const prefs = await getAll<unknown>('pref:')
  return {
    permissionMode: prefs.get('permissionMode') as Settings['permissionMode'] | undefined,
    mcpServers: [...(await getAll<Settings['mcpServers'][number]>('mcp:')).values()]
  }
}
export async function isStillAllowed(key: string) {
  return !!(await chrome.storage.local.get(`allow:${key}`))[`allow:${key}`]
}

// Auto mode: an action runs on its own unless it looks unsafe, and then it pauses for Run with the
// reason. Unsafe means it sends or submits something, or its name says it deletes, pays, buys,
// publishes, signs out or similar. In every mode a password field takes only a vault secret, and
// payment and one-time-code fields take nothing (input.ts).
const RISKY = /\b(delete|remove|erase|destroy|drop|clear|reset|wipe|purge|send|submit|post|publish|share|reply|pay|buy|purchase|order|checkout|check out|transfer|donate|subscribe|unsubscribe|confirm|approve|accept|sign out|log ?out|sign up|register|cancel|close account|deactivate|merge|deploy|revoke|ban|kick)\b/i
const words = (s: string) => s.replace(/[_\-.]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2')
export function riskyName(name: string) {
  return RISKY.exec(words(name))?.[0]?.toLowerCase() ?? null
}

export interface InputRisk { action: 'click' | 'type' | 'press', key?: string, submit?: boolean, element?: { name: string, tag: string, type?: string } | null }
export function inputRisk(a: InputRisk): string | null {
  if (a.action === 'type' && a.submit) return 'it presses Enter to send what it typed'
  if (a.action === 'press' && a.key === 'Enter') return 'Enter can send or submit'
  if (!a.element) return a.action === 'type' ? null : 'the element could not be checked'
  if (a.action === 'click' && (a.element.type === 'submit' || a.element.type === 'image')) return 'it submits a form'
  const word = a.action === 'type' ? null : riskyName(a.element.name)
  return word ? `the element says “${word}”` : null
}

// Tools that declare themselves destructive, or whose name sounds like it, pause in auto mode.
export function toolRisk(name: string, annotations?: { destructiveHint?: unknown } | null): string | null {
  if (annotations?.destructiveHint === true) return 'the tool says it is destructive'
  const word = riskyName(name)
  return word ? `its name says “${word}”` : null
}

export async function permissionMode() {
  return (await storedSettings()).permissionMode ?? 'auto'
}

export async function allow(key: string) {
  if (isAllowed(key)) return
  settings.value.allowedTools = [...(settings.value.allowedTools ?? []), key]
  await saveSettings()
}

export async function revoke(key: string) {
  settings.value.allowedTools = (settings.value.allowedTools ?? []).filter(k => k !== key)
  await saveSettings()
}
