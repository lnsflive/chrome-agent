// Remote MCP servers (Streamable HTTP, bearer token). Their tools are added to the agent next to
// the browser tools. A tool runs without asking only if the server marks it read-only; every
// other tool waits for Run/Decline in the panel, like page actions.
import { createMCPClient, type MCPClient } from '@ai-sdk/mcp'
import type { Tool } from 'ai'

export interface McpServer {
  id: string
  name: string
  url: string
  enabled: boolean
  remember: boolean
}

export interface McpToolInfo {
  server: string
  name: string
  title?: string
  readOnly: boolean
}

// Model-facing tool names must be unique across servers and match ^[a-zA-Z0-9_-]{1,64}$.
export function slug(name: string) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 20) || 'mcp'
}
export function toolKey(server: string, tool: string) {
  return `${slug(server)}__${tool.replace(/[^a-zA-Z0-9_-]/g, '_')}`.slice(0, 64)
}

// Labels for the chat UI, filled in when tools load.
export const mcpTools = new Map<string, McpToolInfo>()

// One client per server for the life of the panel; dropped when its settings change or it fails.
const clients = new Map<string, { sig: string, client: Promise<MCPClient> }>()

function connect(server: McpServer, token: string) {
  const sig = `${server.url}\n${token}`
  const cached = clients.get(server.id)
  if (cached?.sig === sig) return cached.client
  cached?.client.then(c => c.close()).catch(() => {})
  const client = createMCPClient({
    transport: { type: 'http', url: server.url, headers: token ? { Authorization: `Bearer ${token}` } : undefined, redirect: 'follow' },
    onUncaughtError: () => clients.delete(server.id)
  })
  client.catch(() => clients.delete(server.id))
  clients.set(server.id, { sig, client })
  return client
}

export function forget(serverId: string) {
  clients.get(serverId)?.client.then(c => c.close()).catch(() => {})
  clients.delete(serverId)
}

// Used by Settings to test a server before saving.
export async function probe(url: string, token: string) {
  const client = await createMCPClient({ transport: { type: 'http', url, headers: token ? { Authorization: `Bearer ${token}` } : undefined, redirect: 'follow' } })
  try {
    const { tools } = await client.listTools()
    return { name: client.serverInfo?.name, tools: tools.length }
  } finally {
    await client.close().catch(() => {})
  }
}

export interface LoadedMcp {
  tools: Record<string, Tool>
  needsApproval: string[]
  notes: string[]
}

export async function loadMcpTools(servers: McpServer[], tokens: Record<string, string>): Promise<LoadedMcp> {
  const out: LoadedMcp = { tools: {}, needsApproval: [], notes: [] }
  await Promise.all(servers.filter(s => s.enabled).map(async server => {
    try {
      let client: MCPClient
      let defs
      try {
        client = await connect(server, tokens[server.id] ?? '')
        defs = await client.listTools()
      } catch {
        // A cached session may have expired: reconnect once.
        forget(server.id)
        client = await connect(server, tokens[server.id] ?? '')
        defs = await client.listTools()
      }
      const tools = client.toolsFromDefinitions(defs) as Record<string, Tool>
      for (const def of defs.tools) {
        const key = toolKey(server.name, def.name)
        const t = tools[def.name]
        if (!t) continue
        const readOnly = def.annotations?.readOnlyHint === true
        out.tools[key] = { ...t, description: `[${server.name}] ${t.description ?? def.title ?? def.name}` } as Tool
        if (!readOnly) out.needsApproval.push(key)
        mcpTools.set(key, { server: server.name, name: def.name, title: def.title ?? def.annotations?.title, readOnly })
      }
      const instructions = client.instructions?.trim()
      out.notes.push(`MCP server "${server.name}" is connected (${defs.tools.length} tools, prefixed ${slug(server.name)}__).${instructions ? `\nIts instructions: ${instructions.slice(0, 1500)}` : ''}`)
    } catch (e) {
      forget(server.id)
      out.notes.push(`MCP server "${server.name}" could not be reached (${e instanceof Error ? e.message : String(e)}). Its tools are unavailable; tell the user if they ask for them.`)
    }
  }))
  return out
}
