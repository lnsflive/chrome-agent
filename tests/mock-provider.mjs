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

  // MCP server tools: found by suffix in the tools the extension sent.
  const mcpTool = suffix => (body.tools ?? []).map(t => t.function?.name).find(n => n?.endsWith(`__${suffix}`))
  if (/work queue|add work/i.test(question)) {
    const name = /add work/i.test(question) ? mcpTool('add_work') : mcpTool('queue')
    if (!name) return { answer: 'No MCP work tools are connected.' }
    if (!called.includes(name)) return { tool: name, args: /add work/i.test(question) ? { title: question.split(':').pop().trim() } : {} }
    const out = results.at(-1) ? text(results.at(-1).content) : ''
    const queue = out.match(/\{"queue":\[[^\]]*\]\}/)?.[0]
    return { answer: queue ? `Queue: ${JSON.parse(queue).queue.join('; ')}` : 'The tool was not run.' }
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

function sse(res, chunks) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'access-control-allow-origin': '*' })
  let i = 0
  const tick = () => {
    if (i < chunks.length) { res.write(`data: ${JSON.stringify(chunks[i++])}\n\n`); setTimeout(tick, 25) }
    else { res.write('data: [DONE]\n\n'); res.end() }
  }
  tick()
}

const chunk = (model, delta, finish = null) => ({ id: 'mock', object: 'chat.completion.chunk', created: 0, model, choices: [{ index: 0, delta, finish_reason: finish }] })

export function startMockProvider(port = 0) {
  const server = createServer((req, res) => {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization,content-type', 'access-control-allow-methods': 'GET,POST,OPTIONS' }
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end() }
    if (req.url === '/v1/models') { res.writeHead(200, { ...cors, 'content-type': 'application/json' }); return res.end(JSON.stringify({ object: 'list', data: MODELS })) }
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      let raw = ''
      req.on('data', d => { raw += d })
      req.on('end', () => {
        const body = JSON.parse(raw)
        const step = plan(body)
        if (step.tool) {
          return sse(res, [
            chunk(body.model, { role: 'assistant', tool_calls: [{ index: 0, id: `call_${Date.now()}`, type: 'function', function: { name: step.tool, arguments: JSON.stringify(step.args) } }] }),
            chunk(body.model, {}, 'tool_calls')
          ])
        }
        const words = step.answer.split(/(?<=\s)/)
        sse(res, [chunk(body.model, { role: 'assistant', content: '' }), ...words.map(w => chunk(body.model, { content: w })), chunk(body.model, {}, 'stop')])
      })
      return
    }
    res.writeHead(404, cors); res.end()
  })
  return new Promise(resolve => server.listen(port, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/v1` })))
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { url } = await startMockProvider(Number(process.env.PORT ?? 8787))
  console.log(`Mock provider at ${url}`)
}
