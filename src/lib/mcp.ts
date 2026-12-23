// MCP servers the user adds in Settings, reached over Streamable HTTP with an optional bearer
// token. The extension page fetches them directly (host permission), so they need no CORS.
// Only tools are used: list them, and call one. A tool the server does not mark read-only
// (annotations.readOnlyHint) waits for the user in the side panel, like a page action.

export interface McpServer {
  id: string
  name: string
  url: string
  remember: boolean
  // Run every tool of this server without asking (off by default).
  allowAll?: boolean
}

export interface McpTool {
  name: string
  description: string
  inputSchema: unknown
  readOnly: boolean
  destructive?: boolean
}

interface Connection { sessionId?: string, protocol: string }

const PROTOCOL = '2025-06-18'
const connections = new Map<string, Promise<Connection>>()
const toolCache = new Map<string, McpTool[]>()
let nextId = 1

const cacheKey = (s: McpServer, token: string) => `${s.id}\n${s.url}\n${token}`

// Reads a JSON response, or an event stream until the message answering `id` arrives.
async function readMessage(res: Response, id: number | undefined): Promise<Record<string, any> | null> {
  if (res.status === 202 || id === undefined) { await res.body?.cancel(); return null }
  if (!(res.headers.get('content-type') ?? '').includes('text/event-stream')) return await res.json()
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
  let buf = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (value) buf += value.replace(/\r\n/g, '\n')
      let end
      while ((end = buf.indexOf('\n\n')) >= 0) {
        const event = buf.slice(0, end); buf = buf.slice(end + 2)
        const data = event.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n')
        if (!data) continue
        const msg = JSON.parse(data)
        if (msg.id === id) return msg
      }
      if (done) throw new Error('The server closed the stream without an answer')
    }
  } finally {
    reader.cancel().catch(() => {})
  }
}

async function send(server: McpServer, token: string, conn: Connection | null, method: string, params?: unknown, notify = false) {
  const id = notify ? undefined : nextId++
  const headers: Record<string, string> = { 'content-type': 'application/json', 'accept': 'application/json, text/event-stream' }
  if (token) headers.authorization = `Bearer ${token}`
  if (conn?.sessionId) headers['mcp-session-id'] = conn.sessionId
  if (conn) headers['mcp-protocol-version'] = conn.protocol
  const res = await fetch(server.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', ...(id !== undefined ? { id } : {}), method, ...(params !== undefined ? { params } : {}) }) })
  if (!res.ok) {
    const body = await res.text()
    let message = body.slice(0, 300)
    try { message = JSON.parse(body).error?.message ?? message } catch { /* plain text */ }
    throw Object.assign(new Error(`${server.name}: ${res.status} ${message}`.trim()), { status: res.status })
  }
  const msg = await readMessage(res, id)
  if (msg?.error) throw new Error(`${server.name}: ${msg.error.message ?? JSON.stringify(msg.error)}`)
  return { result: msg?.result as Record<string, any> | undefined, sessionId: res.headers.get('mcp-session-id') ?? undefined }
}

function connect(server: McpServer, token: string): Promise<Connection> {
  const key = cacheKey(server, token)
  let conn = connections.get(key)
  if (!conn) {
    conn = (async () => {
      const init = await send(server, token, null, 'initialize', { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'chrome-agent', version: chrome.runtime.getManifest().version } })
      const c: Connection = { sessionId: init.sessionId, protocol: String(init.result?.protocolVersion ?? PROTOCOL) }
      await send(server, token, c, 'notifications/initialized', undefined, true)
      return c
    })()
    connections.set(key, conn)
    conn.catch(() => connections.delete(key))
  }
  return conn
}

// A request on the server's session; an expired session (404) is opened again once.
async function request(server: McpServer, token: string, method: string, params?: unknown) {
  const key = cacheKey(server, token)
  try {
    return (await send(server, token, await connect(server, token), method, params)).result ?? {}
  } catch (e) {
    if ((e as { status?: number }).status !== 404) throw e
    connections.delete(key)
    return (await send(server, token, await connect(server, token), method, params)).result ?? {}
  }
}

export async function listMcpTools(server: McpServer, token: string, refresh = false): Promise<McpTool[]> {
  const key = cacheKey(server, token)
  if (!refresh && toolCache.has(key)) return toolCache.get(key)!
  const tools: McpTool[] = []
  let cursor: string | undefined
  do {
    const page = await request(server, token, 'tools/list', cursor ? { cursor } : {})
    for (const t of (page.tools ?? []) as Array<Record<string, any>>)
      tools.push({ name: String(t.name), description: String(t.description ?? ''), inputSchema: t.inputSchema ?? { type: 'object', properties: {} }, readOnly: t.annotations?.readOnlyHint === true, destructive: t.annotations?.destructiveHint === true })
    cursor = page.nextCursor
  } while (cursor)
  toolCache.set(key, tools)
  return tools
}

export async function callMcpTool(server: McpServer, token: string, name: string, input: Record<string, unknown>) {
  const result = await request(server, token, 'tools/call', { name, arguments: input })
  const content = (result.content ?? []) as Array<Record<string, any>>
  const text = content.filter(c => c.type === 'text').map(c => c.text).join('\n')
  let parsed: unknown = text
  try { parsed = JSON.parse(text) } catch { /* plain text */ }
  return {
    server: server.name,
    tool: name,
    ...(result.isError ? { isError: true } : {}),
    result: result.structuredContent ?? parsed,
    ...(content.some(c => c.type !== 'text') ? { note: `The tool also returned ${content.filter(c => c.type !== 'text').map(c => c.type).join(', ')} content, not shown.` } : {})
  }
}

// Called after settings change, so a new URL or token opens a fresh session.
export function forgetMcpConnections() {
  connections.clear()
  toolCache.clear()
}
