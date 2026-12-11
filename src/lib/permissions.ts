// Standing permissions for actions that otherwise wait for Run/Decline: "Always allow" on the
// confirm card remembers one tool on one MCP server (by URL) or one page action on one site
// (by origin). A server can also be set to allow all of its tools. Read-only tools never ask.
import { saveSettings, settings, type Settings } from './settings.ts'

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
export async function storedSettings() {
  return ((await chrome.storage.local.get('settings')).settings ?? {}) as Partial<Settings>
}
export async function isStillAllowed(key: string) {
  return ((await storedSettings()).allowedTools ?? []).includes(key)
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
