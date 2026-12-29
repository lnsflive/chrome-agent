// A small OpenAI-compatible server for tests and README captures, so neither needs an API key.
// It implements GET /v1/models and streaming POST /v1/chat/completions with tool calls:
// it asks the extension to read (and, when asked about looks, screenshot) a tab, then answers
// from the tool results it actually receives. The extension under test is unchanged.
import { createServer } from 'node:http'

const MODELS = [
  { id: 'demo-claude', owned_by: 'mock', mode: 'chat', max_input_tokens: 200000 },
  { id: 'demo-gpt', owned_by: 'mock', mode: 'chat', max_input_tokens: 400000 },
  { id: 'demo-small', owned_by: 'mock', mode: 'chat', max_input_tokens: 128000 },
  { id: 'demo-embedding', owned_by: 'mock', mode: 'embedding' }
]

const text = c => typeof c === 'string' ? c : (c ?? []).filter(p => p.type === 'text').map(p => p.text).join('\n')

// Decide the next step from the conversation so far: a tool call, or a final answer.
function plan(body) {
  const messages = body.messages
  const lastUser = [...messages].reverse().find(m => m.role === 'user')
  const question = text(lastUser?.content)
  const afterUser = messages.slice(messages.lastIndexOf(lastUser) + 1)
  const results = afterUser.filter(m => m.role === 'tool')
  const called = afterUser.flatMap(m => m.tool_calls ?? []).map(c => c.function.name)
  const system = text(messages.find(m => m.role === 'system')?.content)
  // Like a real model, consider tabs attached anywhere in the conversation, latest last.
  const userText = messages.filter(m => m.role === 'user').map(m => text(m.content)).join('\n')
  const attached = [...(userText + system).matchAll(/\[(\d+)\] ([^\n—]+) —/g)]
    .map(m => ({ id: Number(m[1]), title: m[2].trim() }))
  const activeId = Number(system.match(/active tab is:\n- \[(\d+)\]/)?.[1])
  const lastAttached = attached.filter(a => a.id !== activeId).at(-1)
  const tabId = /attached|invoice|that/i.test(question) && lastAttached ? lastAttached.id : activeId

  // The vault: "What is in my vault?" lists names and kinds; the answer quotes what the tool returned.
  if (/in my vault/i.test(question)) {
    if (!called.includes('vault_keys')) return { tool: 'vault_keys', args: {} }
    const listed = parse(results.at(0))?.entries ?? []
    return { answer: ['Your vault:', '', ...listed.map(e => `- ${e.name} (${e.kind}): \`${e.placeholder}\``)].join('\n') }
  }
  // Readback: "Show me what the page says now" reads the tab and quotes its text and fields.
  if (/what the page says now/i.test(question)) {
    if (!called.includes('read_tab')) return { tool: 'read_tab', args: { tabId: activeId } }
    const page = parse(results.at(0))
    return { answer: `Page: ${page?.title} ${page?.url} ${page?.text} ${JSON.stringify(page?.elements ?? [])}` }
  }
  // "Say the phrase": streams whatever the test set with replies.say(), slowly enough to watch.
  if (/^say the phrase$/i.test(question)) return { answer: phrase, slow: true }
  if (/^screenshot this page$/i.test(question)) {
    if (!called.includes('screenshot_tab')) return { tool: 'screenshot_tab', args: { tabId: activeId } }
    return { answer: `Screenshot: ${text(results.at(0)?.content).slice(0, 300)}` }
  }

  // Acting on a page: read it, then click, type or press a key on the element the question names.
  //   "Type <text> into <field>" (optionally "and send"), "Click <button>", "Press <key> in <field>".
  const typeAsk = question.match(/^type "([^"]*)" into (?:the )?(.+?)( and send)?$/i)
  const clickAsk = question.match(/^click (?:the )?(.+)$/i)
  const pressAsk = question.match(/^press (\w+) in (?:the )?(.+)$/i)
  if (typeAsk || clickAsk || pressAsk) {
    if (!called.includes('read_tab')) return { tool: 'read_tab', args: { tabId: activeId } }
    const page = parse(results.at(0))
    const wanted = (typeAsk?.[2] ?? pressAsk?.[2] ?? clickAsk?.[1] ?? '').toLowerCase()
    const el = page?.elements?.find(e => e.name.toLowerCase().includes(wanted))
    if (!el) return { answer: `There is no "${wanted}" on this page.` }
    if (!called.includes('act_in_tab')) {
      const base = { tabId: page.tabId, url: page.url, ref: el.ref }
      if (typeAsk) return { tool: 'act_in_tab', args: { ...base, action: 'type', text: typeAsk[1], submit: !!typeAsk[3] } }
      if (pressAsk) return { tool: 'act_in_tab', args: { ...base, action: 'press', key: pressAsk[1] } }
      return { tool: 'act_in_tab', args: { ...base, action: 'click' } }
    }
    const raw = results.at(1) ? text(results.at(1).content) : ''
    const done = (() => { try { return JSON.parse(raw) } catch { return raw } })()
    if (!done || typeof done === 'string' && /denied|declined/i.test(done)) return { answer: 'Nothing was done.' }
    if (typeof done === 'string' || !done.done) return { answer: `It did not work: ${typeof done === 'string' ? done : JSON.stringify(done)}` }
    return { answer: `Done: ${typeAsk ? 'typed into' : pressAsk ? 'pressed a key in' : 'clicked'} ${el.name}.` }
  }

  // Page actions (WebMCP): list the page's tools, then run the first one with the item asked for.
  if (/cart|page actions/i.test(question)) {
    if (!called.includes('page_tools')) return { tool: 'page_tools', args: { tabId: activeId } }
    const listed = parse(results.at(0))
    // The shop has the same tool in the page and in a gift-wrap iframe: pick by the question.
    const first = listed?.tools?.find(t => /gift/i.test(question) ? t.frame !== 'top' : t.frame === 'top') ?? listed?.tools?.[0]
    if (/cart/i.test(question) && first && !called.includes('call_page_tool')) {
      const qty = Number(question.match(/(\d+)/)?.[1] ?? 1), item = question.match(/\d+ (\w+)/)?.[1] ?? 'item'
      return { tool: 'call_page_tool', args: { tabId: listed.tabId, url: listed.url, name: first.name, ...(/any frame/i.test(question) ? {} : { frame: first.frame }), input: { item, qty } } }
    }
    if (!first) return { answer: listed?.note ?? 'This page offers no actions.' }
    const ran = parse(results.at(1))
    if (!called.includes('call_page_tool')) return { answer: `This page offers: ${listed.tools.map(t => t.name).join(', ')}.` }
    return { answer: ran?.result ? `Done. Cart now has ${ran.result.count} items.` : 'The action was not run.' }
  }
  // MCP server tools: look them up, then call the read-only list or the note writer.
  // "What notes do I have?", "Add a note: …"; not "release notes" in a question about a page.
  if (/\b(my|what|a) notes?\b/i.test(question)) {
    if (!called.includes('mcp_tools')) return { tool: 'mcp_tools', args: {} }
    const listed = parse(results.at(0))
    const server = listed?.servers?.[0]
    if (!server?.tools) return { answer: `No MCP tools: ${server?.error ?? listed?.note ?? 'none'}` }
    const add = question.match(/add a note:?\s*(.+)/i)?.[1]
    if (!called.includes('call_mcp_tool')) {
      return add
        ? { tool: 'call_mcp_tool', args: { server: server.server, name: 'add_note', input: { text: add } } }
        : { tool: 'call_mcp_tool', args: { server: server.server, name: 'list_notes', input: {} } }
    }
    const ran = parse(results.at(1))
    if (!ran?.result) return { answer: 'The MCP tool was not run.' }
    return { answer: add ? `Saved. You now have ${ran.result.count} notes.` : `Your notes: ${ran.result.notes.join('; ')}.` }
  }
  if (/tabs.*open|open tabs/i.test(question) && !called.includes('list_tabs')) return { tool: 'list_tabs', args: {} }
  if (!/tabs.*open|open tabs/i.test(question) && !called.includes('read_tab')) return { tool: 'read_tab', args: { tabId } }
  if (/look|color|colour|visual|screenshot/i.test(question) && !called.includes('screenshot_tab')) return { tool: 'screenshot_tab', args: { tabId } }
  return { answer: answer(question, results) }
}

function parse(result) {
  if (!result) return undefined
  try { return JSON.parse(text(result.content)) } catch { return undefined }
}

function answer(question, results) {
  const outputs = results.map(r => { try { return JSON.parse(text(r.content)) } catch { return { raw: text(r.content) } } })
  const tabs = outputs.find(Array.isArray)
  if (tabs) {
    return `You have **${tabs.length} tabs** open:\n\n${tabs.map(t => `- ${t.title}${t.active ? ' *(active)*' : ''}`).join('\n')}`
  }
  const page = outputs.find(o => o && o.text)
  if (!page) return 'I could not read that page.'
  const lines = page.text.split('\n').map(s => s.trim()).filter(Boolean)
  const facts = lines.slice(1, 6).map(l => `- ${l}`).join('\n')
  const shot = results.some(r => /Screenshot of/.test(text(r.content)))
  return [`From **${page.title}**:`, '', facts, shot ? '\nThe screenshot shows the same content as the page text.' : ''].join('\n').trim()
}

function sse(res, chunks, delay = 25) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'access-control-allow-origin': '*' })
  let i = 0
  const tick = () => {
    // A held reply sends its first chunk, then waits until the test releases it (see hold()).
    if (i === 1 && held) { held.waiting.push(tick); return }
    if (i < chunks.length) { res.write(`data: ${JSON.stringify(chunks[i++])}\n\n`); setTimeout(tick, delay) }
    else { res.write('data: [DONE]\n\n'); res.end() }
  }
  tick()
}

// Tests hold replies open to check what happens before a reply finishes.
let held = null
let phrase = ''
export const replies = {
  say(text) { phrase = text },
  hold() { held = { waiting: [] } },
  waiting: () => held?.waiting.length ?? 0,
  release() { const w = held?.waiting ?? []; held = null; for (const f of w) f() }
}

const chunk = (model, delta, finish = null) => ({ id: 'mock', object: 'chat.completion.chunk', created: 0, model, choices: [{ index: 0, delta, finish_reason: finish }] })

// Every chat request body the provider received, raw, so tests can check what left the extension.
// Kept in memory only; tests must not print it.
const recorded = []
const auths = []
export const requests = {
  // Whether a chat request carried this bearer key (never returns the header).
  sentKey: key => auths.includes(`Bearer ${key}`),
  all: () => [...recorded],
  clear: () => { recorded.length = 0; auths.length = 0 },
  // Whether any request so far contains the text; never returns or logs the matching request.
  // Whether any request matches the pattern (for content that is not a secret, like image data).
  some: re => recorded.some(r => re.test(r)),
  // The structured results of one tool as the provider received them, parsed, newest last. Only for
  // tools whose output holds no secret.
  toolResults(name) {
    const out = []
    for (const r of recorded) {
      const msgs = JSON.parse(r).messages
      const ids = new Set(msgs.flatMap(m => m.tool_calls ?? []).filter(c => c.function.name === name).map(c => c.id))
      for (const m of msgs) if (m.role === 'tool' && ids.has(m.tool_call_id)) out.push(m.content)
    }
    return out
  },
  contain: marker => recorded.some(r => r.includes(marker) || r.includes(JSON.stringify(marker).slice(1, -1)) || r.includes(encodeURIComponent(marker)))
}

export function startMockProvider(port = 0) {
  const server = createServer((req, res) => {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization,content-type', 'access-control-allow-methods': 'GET,POST,OPTIONS' }
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end() }
    if (req.url === '/v1/models') { res.writeHead(200, { ...cors, 'content-type': 'application/json' }); return res.end(JSON.stringify({ object: 'list', data: MODELS })) }
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      let raw = ''
      req.on('data', d => { raw += d })
      req.on('end', () => {
        recorded.push(raw)
        auths.push(req.headers.authorization ?? '')
        const body = JSON.parse(raw)
        const step = plan(body)
        if (step.tool) {
          return sse(res, [
            chunk(body.model, { role: 'assistant', tool_calls: [{ index: 0, id: `call_${Date.now()}`, type: 'function', function: { name: step.tool, arguments: JSON.stringify(step.args) } }] }),
            chunk(body.model, {}, 'tool_calls')
          ])
        }
        const words = step.answer.split(/(?<=\s)/)
        sse(res, [chunk(body.model, { role: 'assistant', content: '' }), ...words.map(w => chunk(body.model, { content: w })), chunk(body.model, {}, 'stop')], step.slow ? 80 : 25)
      })
      return
    }
    res.writeHead(404, cors); res.end()
  })
  return new Promise(resolve => server.listen(port, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/v1` })))
}

// A Streamable HTTP MCP server with a bearer token, a session id, and two tools: list_notes
// (read-only, answered as JSON) and add_note (writes, answered as an event stream).
export function startMockMcp(token = 'mcp-token-not-secret') {
  const notes = ['water the plants']
  const tools = [
    { name: 'list_notes', description: 'List your notes.', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
    { name: 'add_note', description: 'Add a note.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }
  ]
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', d => { raw += d })
    req.on('end', () => {
      if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(403, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'bad token' } })) }
      const msg = JSON.parse(raw)
      if (msg.method !== 'initialize' && req.headers['mcp-session-id'] !== 's-1') { res.writeHead(404); return res.end() }
      if (msg.id === undefined) { res.writeHead(202); return res.end() }
      const reply = result => JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })
      const text = v => ({ content: [{ type: 'text', text: JSON.stringify(v) }] })
      if (msg.method === 'initialize') { res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 's-1' }); return res.end(reply({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'notes', version: '1' } })) }
      if (msg.method === 'tools/list') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(reply({ tools })) }
      if (msg.method === 'tools/call' && msg.params.name === 'list_notes') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(reply(text({ notes }))) }
      if (msg.method === 'tools/call' && msg.params.name === 'add_note') {
        notes.push(msg.params.arguments.text)
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(': keepalive\n\n')
        return res.end(`event: message\ndata: ${reply(text({ count: notes.length }))}\n\n`)
      }
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'unknown method' } }))
    })
  })
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, notes, token, url: `http://127.0.0.1:${server.address().port}/mcp` })))
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { url } = await startMockProvider(Number(process.env.PORT ?? 8787))
  console.log(`Mock provider at ${url}`)
}
