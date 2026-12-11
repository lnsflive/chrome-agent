// Standing permissions for actions that otherwise wait for Run/Decline: "Always allow" on the
// confirm card remembers one tool on one MCP server (by URL) or one page action on one site
// (by origin). A server can also be set to allow all of its tools. Read-only tools never ask.
import { saveSettings, settings } from './settings.ts'

export function mcpToolKey(serverUrl: string, tool: string) {
  return `mcp ${serverUrl} ${tool}`
}

export function pageToolKey(pageUrl: string, tool: string) {
  let origin = pageUrl
  try { origin = new URL(pageUrl).origin } catch { /* keep as given */ }
  return `page ${origin} ${tool}`
}

// For the Settings list: "add_note on https://example.com/mcp".
export function describeKey(key: string) {
  const [kind, where, ...tool] = key.split(' ')
  return { kind: kind === 'page' ? 'Page action' : 'MCP tool', tool: tool.join(' '), where: where ?? '' }
}

export const isAllowed = (key: string) => (settings.value.allowedTools ?? []).includes(key)

export async function allow(key: string) {
  if (isAllowed(key)) return
  settings.value.allowedTools = [...(settings.value.allowedTools ?? []), key]
  await saveSettings()
}

export async function revoke(key: string) {
  settings.value.allowedTools = (settings.value.allowedTools ?? []).filter(k => k !== key)
  await saveSettings()
}
