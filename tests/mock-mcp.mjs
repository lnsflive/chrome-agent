// A small MCP server (Streamable HTTP, JSON responses) for the e2e test. Like webbot, it answers
// with an empty tool list when the bearer token is wrong instead of 401, so clients skip OAuth.
import { createServer } from 'node:http'

export const TOKEN = 'mcp-test-token'

const TOOLS = [
  { name: 'queue', title: 'Work queue', description: 'List the items in the work queue', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
  { name: 'add_work', title: 'Add work', description: 'Add an item to the work queue', inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] } }
]

export function startMockMcp() {
  const state = { queue: ['Review PR 12'], calls: [] }
  const server = createServer((req, res) => {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET,POST,DELETE,OPTIONS' }
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end() }
    if (req.method !== 'POST') { res.writeHead(req.method === 'DELETE' ? 200 : 405, cors); return res.end() }
    let raw = ''
    req.on('data', d => { raw += d })
    req.on('end', () => {
      const msg = JSON.parse(raw)
      const authed = req.headers.authorization === `Bearer ${TOKEN}`
      if (msg.id === undefined) { res.writeHead(202, cors); return res.end() }
      const reply = result => { res.writeHead(200, { ...cors, 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...result })) }
      if (msg.method === 'initialize') return reply({ result: { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'demo-work', version: '1.0.0' } } })
      if (msg.method === 'tools/list') return reply({ result: { tools: authed ? TOOLS : [] } })
      if (msg.method === 'tools/call') {
        if (!authed) return reply({ error: { code: -32602, message: 'Unknown tool' } })
        state.calls.push(msg.params)
        if (msg.params.name === 'add_work') state.queue.push(msg.params.arguments.title)
        return reply({ result: { content: [{ type: 'text', text: JSON.stringify({ queue: state.queue }) }] } })
      }
      if (msg.method === 'ping') return reply({ result: {} })
      reply({ error: { code: -32601, message: `Method not found: ${msg.method}` } })
    })
  })
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, state, url: `http://127.0.0.1:${server.address().port}/mcp` })))
}
