// Loads dist/ into a throwaway Chromium and drives the side panel.
// With no settings it runs against tests/mock-provider.mjs, so no API key is needed.
// Against a real provider: CA_BASE_URL=https://…/v1 CA_KEY=… CA_MODELS=model-a,model-b node tests/e2e.mjs
import { chromium } from 'playwright-core'
import { startMockMcp, startMockProvider } from './mock-provider.mjs'
import { closeSettings, openSettings, settingsSection } from './settings-nav.mjs'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const dist = resolve(import.meta.dirname, '../dist')
const out = resolve(import.meta.dirname, '../.probe')
const exe = process.env.CA_CHROME ?? `${process.env.HOME}/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome`
const mock = process.env.CA_BASE_URL ? null : await startMockProvider()
const baseUrl = process.env.CA_BASE_URL ?? mock.url, key = process.env.CA_KEY ?? 'mock-key-not-secret'
const mcp = await startMockMcp()
const models = (process.env.CA_MODELS ?? (mock ? 'demo-claude,demo-gpt' : '')).split(',').filter(Boolean)
if (!models.length) throw new Error('Set CA_MODELS when CA_BASE_URL is set')

// Two local pages with known content so answers can be checked exactly.
const pages = {
  '/recipe': '<title>Lemon Cake Recipe</title><main><h1>Lemon Cake</h1><p>Bake at 175 C for 38 minutes. Uses 3 lemons and 200 g sugar.</p></main>',
  // A page with one WebMCP tool. Uses Chrome's API when it is enabled, otherwise a stand-in
  // with the same shape (getTools / executeTool returning a JSON string).
  '/shop': `<title>Fruit Shop</title><main><h1>Fruit Shop</h1><p id="cart">Cart: 0 items</p>
    <iframe name="gift" srcdoc="<p>Gift wrap</p>"></iframe></main><script>
    const makeTool = (w, description) => ({
      name: 'add_to_cart', description, inputSchema: { type: 'object', properties: { item: { type: 'string' }, qty: { type: 'number' } }, required: ['item'] },
      execute: async ({ item, qty = 1 }) => { w.cart ??= []; for (let i = 0; i < qty; i++) w.cart.push(item); if (w === window) document.getElementById('cart').textContent = 'Cart: ' + cart.length + ' items'; return JSON.stringify({ count: w.cart.length }) }
    })
    window.cart = []
    const gift = frames[0]
    const tools = [[window, makeTool(window, 'Add an item to the cart')], [gift, makeTool(gift, 'Add an item to the gift-wrap cart')]]
    if (document.modelContext?.registerTool) {
      document.modelContext.registerTool(tools[0][1])
      gift.document.modelContext.registerTool(tools[1][1])
    } else document.modelContext = {
      getTools: async () => tools.map(([source, t]) => ({ name: t.name, description: t.description, inputSchema: JSON.stringify(t.inputSchema), source })),
      executeTool: async (t, input) => tools.find(([source]) => source === t.source)[1].execute(input)
    }
  </script>`,
  // A chat room like Rocket.Chat: a contenteditable composer that sends on Enter, a search box that
  // only accepts input the way React does (its value setter), a Clear button and a password field.
  '/room': `<title>Team Room</title><main><h1>Team Room</h1>
    <ul id="log"></ul>
    <label>Search <input id="search" placeholder="Search messages"></label><p id="searched">none</p>
    <div id="composer" contenteditable="true" role="textbox" aria-label="Message"></div>
    <button id="clear" type="button">Clear history</button>
    <label>Password <input type="password" name="password"></label></main><script>
    const log = document.getElementById('log')
    document.getElementById('composer').addEventListener('keydown', e => {
      if (e.key !== 'Enter') return
      e.preventDefault()
      const li = document.createElement('li'); li.textContent = e.target.innerText.trim(); log.append(li); e.target.textContent = ''
    })
    // Like React: listens to input events and reads the value through the prototype setter's tracker.
    const search = document.getElementById('search')
    search.addEventListener('input', e => { document.getElementById('searched').textContent = e.target.value || 'none' })
    document.getElementById('clear').addEventListener('click', () => { log.textContent = '' })
  </script>`,
  '/invoice': '<title>Invoice 7731</title><main><h1>Invoice 7731</h1><p>Total due: $4,210.55 by March 9.</p><div style="background:#c026d3;color:white;padding:40px;font-size:40px">PAID</div></main>'
}
const server = createServer((req, res) => { res.setHeader('content-type', 'text/html'); res.end(pages[req.url.split('?')[0]] ?? 'not found') })
await new Promise(r => server.listen(0, '127.0.0.1', r))
const origin = `http://127.0.0.1:${server.address().port}`

const profile = mkdtempSync(join(tmpdir(), 'ca-e2e-'))
const ctx = await chromium.launchPersistentContext(profile, {
  executablePath: exe, headless: true, viewport: { width: 1200, height: 800 },
  permissions: ['clipboard-read', 'clipboard-write'],
  args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`, '--headless=new']
})
const results = []
// Waits for the chat to go busy and back to ready (or error), then returns the last message.
async function waitForReply(panel, sentCount) {
  await panel.waitForFunction(n => document.querySelectorAll('article').length > n, sentCount, { timeout: 30000 })
  await panel.waitForFunction(() => ['ready', 'error'].includes(document.querySelector('[data-chat-status]')?.dataset.chatStatus ?? ''), null, { timeout: 180000 })
  const status = await panel.locator('[data-chat-status]').getAttribute('data-chat-status')
  if (status === 'error') throw new Error('chat error: ' + await panel.locator('[role="alert"]').innerText().catch(() => '?'))
  return panel.locator('article').last()
}
// What storage holds, read the way the app reads it (one key per record, tombstones win). Runs in
// the service worker. Tests read through this, not the raw keys.
const READ_STORE = async () => {
  const all = await chrome.storage.local.get(null)
  const sess = await chrome.storage.session.get(null)
  const deleted = new Set(Object.keys(all).filter(k => k.startsWith('deleted:')).map(k => k.slice(8)))
  const chats = Object.keys(all).filter(k => k.startsWith('meta:')).map(k => k.slice(5))
    .filter(id => !deleted.has(id) && all[`chat:${id}:${all[`meta:${id}`].rev}`])
    .map(id => { const m = all[`meta:${id}`]; return { id, title: all[`title:${id}`] ?? m.title, renamed: `title:${id}` in all, pinned: `pin:${id}` in all, count: all[`chat:${id}:${m.rev}`].messages.length, draft: all[`draft:${id}`] } })
  const pick = p => Object.keys(all).filter(k => k.startsWith(p)).map(k => [k.slice(p.length), all[k]])
  return {
    chats, deleted: [...deleted], openChat: all.openChat,
    providers: pick('provider:').map(([, v]) => v), mcpServers: pick('mcp:').map(([, v]) => v),
    allowedTools: pick('allow:').map(([k]) => k), permissionMode: all['pref:permissionMode'],
    localCreds: pick('cred:').map(([k]) => k), sessionCreds: Object.keys(sess).filter(k => k.startsWith('cred:')).map(k => k.slice(5)),
    modelCaches: Object.keys(all).filter(k => k.startsWith('models:')).map(k => k.slice(7)),
    leftovers: Object.keys(all).filter(k => /^(chat|meta|title|pin|draft):/.test(k) && deleted.has(k.split(':')[1])),
    raw: Object.keys(all)
  }
}
let sw
const readStore = () => sw.evaluate(READ_STORE)
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`) }
try {
  sw = ctx.serviceWorkers()[0] ?? await ctx.waitForEvent('serviceworker')
  const id = new URL(sw.url()).host

  const invoice = await ctx.newPage(); await invoice.goto(`${origin}/invoice`)
  const recipe = await ctx.newPage(); await recipe.goto(`${origin}/recipe`)
  await recipe.bringToFront()

  // The side panel is a normal extension page; open it in its own window so the tab under test stays active.
  const panel = await ctx.newPage()
  await panel.setViewportSize({ width: 420, height: 800 })
  await panel.goto(`chrome-extension://${id}/sidepanel.html`)
  await recipe.bringToFront()

  // First run opens Settings on Providers, with Add in reach.
  await panel.locator('[data-settings-screen="providers"]').waitFor()
  await panel.screenshot({ path: `${out}/01-settings-empty.png`, timeout: 5000 }).catch(() => {})
  check('first run opens Settings on Providers with Add', await panel.getByRole('button', { name: 'Add provider' }).isVisible())

  await panel.getByRole('button', { name: 'Add provider' }).click()
  await panel.getByRole('menuitem', { name: 'Custom / gateway' }).click()
  await panel.getByPlaceholder('My gateway').fill('Test gateway')
  await panel.getByPlaceholder('https://api.openai.com/v1').fill(baseUrl)
  await panel.getByPlaceholder('sk-…').fill(key)
  await panel.screenshot({ path: `${out}/02-provider-form.png`, timeout: 5000 }).catch(() => {})
  await panel.getByRole('button', { name: 'Save' }).click()
  await panel.getByText('Test gateway').first().waitFor()
  const keyShown = await panel.locator(`text=${key.slice(-8)}`).count()
  check('provider saved, key not displayed', keyShown === 0)
  const store0 = await readStore()
  const stored = { hasKey: store0.localCreds.length, providers: store0.providers.length, modelCaches: store0.modelCaches.length }
  check('key in chrome.storage.local, models cached', stored.hasKey === 1 && stored.providers === 1 && stored.modelCaches === 1 && store0.localCreds[0] === store0.providers[0].id && store0.modelCaches[0] === store0.providers[0].id, JSON.stringify(stored))
  await panel.screenshot({ path: `${out}/03-settings-saved.png`, timeout: 5000 }).catch(() => {})

  // An MCP server: a wrong token is refused, the right one lists its tools.
  await settingsSection(panel, 'mcp')
  await panel.getByRole('button', { name: 'Add MCP server' }).click()
  await panel.getByPlaceholder('my-service').fill('notes')
  await panel.getByPlaceholder('https://example.com/mcp').fill(mcp.url)
  await panel.getByPlaceholder('Optional').fill('wrong-token')
  await panel.getByRole('button', { name: 'Save' }).click()
  await panel.getByText(/bad token/).first().waitFor()
  check('MCP server with a wrong token is refused', await panel.getByPlaceholder('my-service').isVisible())
  await panel.getByPlaceholder('Optional').fill(mcp.token)
  await panel.getByRole('button', { name: 'Save' }).click()
  await panel.getByText('2 tools', { exact: true }).waitFor()
  check('MCP server saved with its tools', (await panel.getByText(mcp.url).count()) === 1)
  await panel.screenshot({ path: `${out}/03b-mcp-saved.png`, timeout: 5000 }).catch(() => {})

  await closeSettings(panel)
  await panel.getByText('What can I help with?').waitFor()

  // Permission mode defaults to Auto. The confirm-card checks below run in Manual; Auto is checked
  // on its own at the end.
  const modeButton = panel.getByRole('button', { name: 'Permission mode' })
  const setMode = async (label) => {
    await modeButton.click()
    await panel.getByRole('menuitemcheckbox', { name: new RegExp(label) }).click()
    await panel.keyboard.press('Escape')
    await panel.waitForFunction(m => document.querySelector('[data-permission-mode]')?.getAttribute('data-permission-mode') === m, label.split(' ')[0].toLowerCase())
  }
  check('permission mode defaults to Auto', (await modeButton.getAttribute('data-permission-mode')) === 'auto' && /Auto/.test(await modeButton.innerText()))
  await modeButton.click()
  await panel.screenshot({ path: `${out}/03c-permission-mode.png`, timeout: 5000 }).catch(() => {})
  await panel.keyboard.press('Escape')
  await setMode('Manual')
  check('Manual is saved', (await readStore()).permissionMode === 'manual')

  for (const [i, model] of models.entries()) {
    if (i > 0) await panel.locator('header').getByRole('button', { name: 'New chat', exact: true }).click()
    await recipe.bringToFront()
    // Pick the model from the discovered list.
    await panel.getByRole('button', { name: i === 0 ? 'Choose model' : models[i - 1] }).click()
    const count = await panel.getByText(/models discovered/).textContent()
    if (i === 0) {
      await panel.screenshot({ path: `${out}/04-model-picker.png`, timeout: 5000 }).catch(() => {})
      check('models discovered', /\d+ models discovered/.test(count) && !count.startsWith('0'), count)
      const embed = await panel.getByRole('option', { name: /embedding/i }).count()
      check('embedding models filtered out', embed === 0)
    }
    await panel.getByPlaceholder('Search models…').fill(model)
    await panel.getByRole('option', { name: new RegExp(`^${model.replace(/\./g, '\\.')}`) }).first().click()

    // 1. Current tab, no tools named in the prompt.
    const prompt = panel.getByPlaceholder(/Ask about this tab/)
    await prompt.fill('How long do I bake this, and how many lemons?')
    await prompt.press('Enter')
    let reply = await waitForReply(panel, 0)
    let answer = await reply.innerText()
    check(`[${model}] reads current tab`, /38/.test(answer) && /3|three/i.test(answer), answer.replace(/\s+/g, ' ').slice(0, 140))

    // 2. Another tab attached with the @ picker, plus a screenshot question.
    await panel.getByRole('button', { name: 'Attach tabs' }).click()
    await panel.getByRole('option', { name: /Invoice 7731/ }).click()
    await panel.keyboard.press('Escape')
    await prompt.fill('For the attached invoice: what is the total due, and what word is in the big colored box and what color is it? Take a screenshot to check the color.')
    await panel.screenshot({ path: `${out}/05-${i}-attached.png`, timeout: 5000 }).catch(() => {})
    await prompt.press('Enter')
    reply = await waitForReply(panel, 2)
    answer = await reply.innerText()
    const tools = await reply.locator('button').allInnerTexts()
    check(`[${model}] reads attached tab`, /4,?210\.55/.test(answer), answer.replace(/\s+/g, ' ').slice(0, 160))
    const shot = tools.some(t => /screenshot/i.test(t))
    check(`[${model}] ${mock ? 'took screenshot' : 'sees screenshot'}`, shot && (mock || (/PAID/i.test(answer) && /(purple|magenta|fuchsia|pink|violet)/i.test(answer))), tools.join(' | ').slice(0, 120))
    const active = await sw.evaluate(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.title)
    await panel.screenshot({ path: `${out}/06-${i}-answer.png`, timeout: 5000 }).catch(() => {})
    check(`[${model}] active tab restored after screenshot`, active !== 'Invoice 7731', String(active))
    const chips = await panel.locator('article').nth(-2).locator('text=Invoice 7731').count()
    const leaked = await panel.locator('article').nth(-2).innerText()
    check(`[${model}] attached tab shown as chip, not text`, chips >= 1 && !/attached:|\[Attached tabs/.test(leaked))

    // 3. Follow-up that only makes sense if the model remembers which tab was attached.
    await prompt.fill('When is that invoice due? Answer in one short sentence.')
    await prompt.press('Enter')
    reply = await waitForReply(panel, 4)
    answer = await reply.innerText()
    check(`[${model}] follow-up remembers attached tab`, /march\s*9|9\s*march|3\/9/i.test(answer), answer.replace(/\s+/g, ' ').slice(0, 140))
  }

  // Page actions (WebMCP): each call waits for Run or Decline in the panel.
  {
    await panel.locator('header').getByRole('button', { name: 'New chat', exact: true }).click()
    const shop = await ctx.newPage(); await shop.goto(`${origin}/shop`)
    await shop.bringToFront()
    const prompt = panel.getByPlaceholder(/Ask about this tab/)
    await prompt.fill('Add 3 lemons to my cart')
    await prompt.press('Enter')
    const confirm = panel.locator('[data-page-action-confirm]')
    await confirm.waitFor({ timeout: 30000 })
    const card = await confirm.innerText()
    check('page action waits for confirmation', /add_to_cart/.test(card) && /Fruit Shop/.test(card) && /lemons/.test(card) && (await shop.evaluate(() => cart.length)) === 0, card.replace(/\s+/g, ' ').slice(0, 140))
    await panel.screenshot({ path: `${out}/08-page-action-confirm.png`, timeout: 5000 }).catch(() => {})
    await confirm.getByRole('button', { name: 'Run' }).click()
    let reply = await waitForReply(panel, 0)
    let answer = await reply.innerText()
    check('confirmed page action runs', (await shop.evaluate(() => cart.length)) === 3 && /3 items/.test(answer), answer.replace(/\s+/g, ' ').slice(0, 140))
    await panel.screenshot({ path: `${out}/09-page-action-done.png`, timeout: 5000 }).catch(() => {})

    await prompt.fill('Add 2 pears to my cart')
    await prompt.press('Enter')
    await confirm.waitFor({ timeout: 30000 })
    await confirm.getByRole('button', { name: 'Decline' }).click()
    reply = await waitForReply(panel, 2)
    answer = await reply.innerText()
    check('declined page action does not run', (await shop.evaluate(() => cart.length)) === 3 && /not run/.test(answer), answer.replace(/\s+/g, ' ').slice(0, 140))

    // The same tool name in the page and in an iframe: the call names the frame, the card shows it,
    // and a call without a frame is refused instead of guessing.
    await prompt.fill('Add 1 kiwi to my gift cart')
    await prompt.press('Enter')
    await confirm.waitFor({ timeout: 30000 })
    const giftCard = await confirm.innerText()
    await confirm.getByRole('button', { name: 'Run' }).click()
    reply = await waitForReply(panel, 4)
    const giftCart = await shop.evaluate(() => [cart.length, frames[0].cart?.length ?? 0])
    check('iframe action runs in its own frame', /iframe 0/.test(giftCard) && giftCart[0] === 3 && giftCart[1] === 1, `${giftCart} · ${giftCard.replace(/\s+/g, ' ').slice(0, 60)}`)

    await prompt.fill('Add 1 fig to my cart, any frame')
    await prompt.press('Enter')
    await confirm.waitFor({ timeout: 30000 })
    await confirm.getByRole('button', { name: 'Run' }).click()
    reply = await waitForReply(panel, 6)
    await reply.getByRole('button', { name: /page action/ }).last().click()
    const ambiguous = (await reply.locator('pre').allInnerTexts()).join(' ')
    const figCart = await shop.evaluate(() => [cart.length, frames[0].cart?.length ?? 0])
    check('ambiguous tool name is refused', /More than one frame/.test(ambiguous) && figCart[0] === 3 && figCart[1] === 1, ambiguous.slice(0, 120))

    // The tab moves to another page while the card waits: Run must not act on the new page.
    await prompt.fill('Add 4 plums to my cart')
    await prompt.press('Enter')
    await confirm.waitFor({ timeout: 30000 })
    await shop.goto(`${origin}/shop?other`)
    await confirm.getByRole('button', { name: 'Run' }).click()
    reply = await waitForReply(panel, 8)
    answer = await reply.innerText()
    await reply.getByRole('button', { name: /page action/ }).last().click()
    const refused = await reply.locator('pre').allInnerTexts()
    check('confirmed action is refused after the tab navigates', (await shop.evaluate(() => cart.length)) === 0 && /not the page you confirmed/.test(refused.join(' ')), refused.join(' ').slice(0, 140))

    await recipe.bringToFront()
    await prompt.fill('What page actions does this page offer?')
    await prompt.press('Enter')
    reply = await waitForReply(panel, 10)
    answer = await reply.innerText()
    check('page without WebMCP reports no tools', /offers no WebMCP tools/.test(answer), answer.replace(/\s+/g, ' ').slice(0, 140))
  }

  // MCP tools: a read-only tool runs at once; one that writes waits for Run.
  {
    await panel.locator('header').getByRole('button', { name: 'New chat', exact: true }).click()
    const prompt = panel.getByPlaceholder(/Ask about this tab/)
    await prompt.fill('What notes do I have?')
    await prompt.press('Enter')
    let reply = await waitForReply(panel, 0)
    let answer = await reply.innerText()
    check('read-only MCP tool runs without asking', /water the plants/.test(answer) && (await panel.locator('[data-mcp-confirm]').count()) === 0, answer.replace(/\s+/g, ' ').slice(0, 140))

    await prompt.fill('Add a note: buy lemons')
    await prompt.press('Enter')
    const confirm = panel.locator('[data-mcp-confirm]')
    await confirm.waitFor({ timeout: 30000 })
    const card = await confirm.innerText()
    check('MCP tool that writes waits for confirmation', /add_note/.test(card) && /notes/.test(card) && /buy lemons/.test(card) && mcp.notes.length === 1, card.replace(/\s+/g, ' ').slice(0, 140))
    await panel.screenshot({ path: `${out}/10-mcp-confirm.png`, timeout: 5000 }).catch(() => {})
    await confirm.getByRole('button', { name: 'Run' }).click()
    reply = await waitForReply(panel, 2)
    answer = await reply.innerText()
    check('confirmed MCP tool runs', mcp.notes.at(-1) === 'buy lemons' && /2 notes/.test(answer), answer.replace(/\s+/g, ' ').slice(0, 140))

    await prompt.fill('Add a note: sell pears')
    await prompt.press('Enter')
    await confirm.waitFor({ timeout: 30000 })
    await confirm.getByRole('button', { name: 'Decline' }).click()
    reply = await waitForReply(panel, 4)
    answer = await reply.innerText()
    check('declined MCP tool does not run', mcp.notes.length === 2 && /not run/.test(answer), answer.replace(/\s+/g, ' ').slice(0, 140))
  
    // "Always allow this tool": this call runs, and the next one runs without a card.
    await prompt.fill('Add a note: walk the dog')
    await prompt.press('Enter')
    await confirm.waitFor({ timeout: 30000 })
    await confirm.getByRole('button', { name: 'Always allow this tool' }).click()
    reply = await waitForReply(panel, 6)
    await prompt.fill('Add a note: call the bank')
    await prompt.press('Enter')
    reply = await waitForReply(panel, 8)
    answer = await reply.innerText()
    await reply.hover()
    await reply.locator('[data-copy]').click()
    const copiedLabel = await reply.locator('[data-copy][aria-label="Copied"]').waitFor({ timeout: 2000 }).then(() => 'Copied', () => 'Copy')
    const tip = await panel.locator('[role="tooltip"]').allInnerTexts()
    const noLabel = !(await reply.locator('[data-copy]').innerText()).trim()
    const clip = await panel.evaluate(() => navigator.clipboard.readText()).catch(e => String(e))
    await panel.waitForTimeout(2300)
    check('Copy shows Copied in its tooltip (no label), then resets', copiedLabel === 'Copied' && tip.includes('Copied') && noLabel && /4 notes/.test(clip) && (await reply.locator('[data-copy]').getAttribute('aria-label')) === 'Copy', `${copiedLabel} · ${JSON.stringify(tip)} · ${clip.slice(0, 60)}`)
    check('always-allowed MCP tool runs without asking next time', mcp.notes.at(-2) === 'walk the dog' && mcp.notes.at(-1) === 'call the bank' && (await confirm.count()) === 0, answer.replace(/\s+/g, ' ').slice(0, 140))
  }

  // Page actions: "Always allow on <site>" covers later calls of that action on that site.
  {
    await panel.locator('header').getByRole('button', { name: 'New chat', exact: true }).click()
    const shop = await ctx.newPage(); await shop.goto(`${origin}/shop`)
    await shop.bringToFront()
    const prompt = panel.getByPlaceholder(/Ask about this tab/)
    const confirm = panel.locator('[data-page-action-confirm]')
    await prompt.fill('Add 2 limes to my cart')
    await prompt.press('Enter')
    await confirm.waitFor({ timeout: 30000 })
    await confirm.getByRole('button', { name: /Always allow on/ }).click()
    await waitForReply(panel, 0)
    await prompt.fill('Add 1 mango to my cart')
    await prompt.press('Enter')
    await waitForReply(panel, 2)
    check('always-allowed page action runs without asking next time', (await shop.evaluate(() => cart.length)) === 3 && (await confirm.count()) === 0, String(await shop.evaluate(() => cart.join(','))))

    // Settings lists both, and removing one makes it ask again, also in another window's panel.
    const panel2 = await ctx.newPage()
    await panel2.goto(`chrome-extension://${id}/sidepanel.html`)
    await openSettings(panel2, 'permissions')
    await panel2.locator('[data-allowed-tools]').getByText('add_to_cart').waitFor()
    await openSettings(panel, 'permissions')
    const allowed = await panel.locator('[data-allowed-tools]').innerText()
    await panel.screenshot({ path: `${out}/11-always-allowed.png`, timeout: 5000 }).catch(() => {})
    await panel.getByRole('button', { name: 'Stop allowing add_to_cart' }).click()
    // The removal is a queued write: wait for storage to show it (bounded), then check exactly.
    await panel.locator('[data-allowed-tools]').getByText('add_to_cart').waitFor({ state: 'detached', timeout: 5000 }).catch(() => {})
    for (let i = 0; i < 100 && (await readStore()).allowedTools.some(k => /add_to_cart/.test(k)); i++) await panel.waitForTimeout(50)
    const after = (await readStore()).allowedTools
    const gone = await panel2.locator('[data-allowed-tools]').getByText('add_to_cart').waitFor({ state: 'detached', timeout: 5000 }).then(() => true, () => false)
    check('removal reaches the panel in another window', gone)
    await panel2.close()
    check('allowed actions listed in Settings and removable', /add_note/.test(allowed) && /add_to_cart/.test(allowed) && after.length === 1 && /add_note/.test(after[0]), JSON.stringify(after))
    await closeSettings(panel)
  }

  const chats = (await readStore()).chats.length
  check('chats saved to history', chats === models.length + 3, `${chats} saved`)

  // Acting on a page: every click, type and key press waits for Run and shows the exact text.
  {
    const room = await ctx.newPage(); await room.goto(`${origin}/room`)
    await room.bringToFront()
    await panel.locator('header').getByRole('button', { name: 'New chat', exact: true }).click()
    const prompt = panel.getByPlaceholder(/Ask about/)
    const card = panel.locator('[data-input-confirm]')
    const logged = () => room.evaluate(() => [...document.querySelectorAll('#log li')].map(li => li.textContent))

    await prompt.fill('Type "Hello team" into the message and send')
    await prompt.press('Enter')
    await card.waitFor({ timeout: 30000 })
    const shown = await card.innerText()
    check('typing waits for Run and shows the element, page and exact text', /Type into/.test(shown) && /“Message”/.test(shown) && /Team Room/.test(shown) && (await card.locator('[data-input-text]').innerText()) === 'Hello team' && /then Enter to send/.test(shown) && !(await logged()).length, shown.replace(/\s+/g, ' ').slice(0, 160))
    check('no Always allow for page input', !(await card.getByRole('button', { name: /Always allow/ }).count()))
    await panel.screenshot({ path: `${out}/13-input-confirm.png`, timeout: 5000 }).catch(() => {})
    await card.getByRole('button', { name: 'Run' }).click()
    let reply = await waitForReply(panel, 0)
    check('confirmed typing reaches a contenteditable composer and sends', JSON.stringify(await logged()) === '["Hello team"]' && /Done: typed into Message/.test(await reply.innerText()), JSON.stringify(await logged()))

    await prompt.fill('Type "budget" into the search')
    await prompt.press('Enter')
    await card.waitFor({ timeout: 30000 })
    await card.getByRole('button', { name: 'Run' }).click()
    reply = await waitForReply(panel, 2)
    check('typing reaches a field that listens like React', (await room.locator('#searched').innerText()) === 'budget' && (await room.locator('#search').inputValue()) === 'budget')

    await prompt.fill('Click the clear history')
    await prompt.press('Enter')
    await card.waitFor({ timeout: 30000 })
    await card.getByRole('button', { name: 'Decline' }).click()
    reply = await waitForReply(panel, 4)
    check('declined click does nothing', (await logged()).length === 1 && /Nothing was done/.test(await reply.innerText()))

    await prompt.fill('Type "hunter2" into the password')
    await prompt.press('Enter')
    await card.waitFor({ timeout: 30000 })
    await panel.waitForFunction(() => /Only a vault secret/.test(document.querySelector('[data-input-confirm]')?.innerText ?? ''), null, { timeout: 5000 })
    check('typing plain text into a password field cannot be run', await card.getByRole('button', { name: 'Run' }).isDisabled() && (await room.locator('input[type=password]').inputValue()) === '')
    await card.getByRole('button', { name: 'Decline' }).click()
    await waitForReply(panel, 6)

    // A click confirmed for one page is refused once the tab has moved on.
    await prompt.fill('Click the clear history')
    await prompt.press('Enter')
    await card.waitFor({ timeout: 30000 })
    await room.goto(`${origin}/room?moved`)
    await card.getByRole('button', { name: 'Run' }).click()
    reply = await waitForReply(panel, 8)
    check('a confirmed click is refused after the tab navigates', /not the page you confirmed|no longer on the page|did not work/i.test(await reply.innerText()), (await reply.innerText()).replace(/\s+/g, ' ').slice(0, 120))
    await room.close()
  }

  // Auto: plain typing and clicks run on their own; sending, risky-sounding controls and destructive
  // tools pause with the reason. Then back to Manual for the rest.
  {
    await setMode('Auto')
    const room = await ctx.newPage(); await room.goto(`${origin}/room`)
    await room.bringToFront()
    await panel.locator('header').getByRole('button', { name: 'New chat', exact: true }).click()
    const prompt = panel.getByPlaceholder(/Ask about/)
    const card = panel.locator('[data-input-confirm]')
    const logged = () => room.evaluate(() => document.querySelectorAll('#log li').length)

    await prompt.fill('Type "lemons" into the search')
    await prompt.press('Enter')
    let reply = await waitForReply(panel, 0)
    check('Auto types into a field without asking', (await room.locator('#searched').innerText()) === 'lemons' && !(await card.count()) && /Done/.test(await reply.innerText()))

    await prompt.fill('Type "Hi all" into the message and send')
    await prompt.press('Enter')
    await card.waitFor({ timeout: 30000 })
    const why = await card.locator('[data-paused-reason]').innerText()
    check('Auto pauses before sending, and says why', /Paused in Auto because it presses Enter/.test(why) && (await logged()) === 0, why)
    await card.getByRole('button', { name: 'Run' }).click()
    reply = await waitForReply(panel, 2)
    check('the paused send runs after Run', (await logged()) === 1)

    await prompt.fill('Click the clear history')
    await prompt.press('Enter')
    await card.waitFor({ timeout: 30000 })
    const clearWhy = await card.locator('[data-paused-reason]').innerText()
    check('Auto pauses on a risky-sounding button', /“clear”/.test(clearWhy) && (await logged()) === 1, clearWhy)
    await card.getByRole('button', { name: 'Decline' }).click()
    await waitForReply(panel, 4)
    check('declining the paused click does nothing', (await logged()) === 1)

    const before = mcp.notes.length
    await prompt.fill('Add a note: feed the cat')
    await prompt.press('Enter')
    reply = await waitForReply(panel, 6)
    check('Auto runs a non-destructive MCP tool without asking', mcp.notes.length === before + 1 && !(await panel.locator('[data-mcp-confirm]').count()), (await reply.innerText()).slice(0, 80))
    // Full access: sending and a risky-sounding button run without a card; password still refused.
    await setMode('Full access')
    check('Full access is shown as a warning', (await modeButton.innerText()).includes('Full access'))
    await prompt.fill('Type "From full access" into the message and send')
    await prompt.press('Enter')
    reply = await waitForReply(panel, 8)
    check('Full access sends without asking', (await logged()) === 2 && !(await card.count()), String(await logged()))
    await prompt.fill('Type "hunter2" into the password')
    await prompt.press('Enter')
    reply = await waitForReply(panel, 10)
    check('Full access still refuses plain text in password fields', (await room.locator('input[type=password]').inputValue()) === '' && /did not work|Only a vault secret/i.test(await reply.innerText()), (await reply.innerText()).slice(0, 100))
    await room.close()
    await setMode('Manual')
  }

  // Message actions: copy your own message, edit and resend it, retry a response, branch from either.
  {
    await panel.locator('header').getByRole('button', { name: 'New chat', exact: true }).click()
    await recipe.bringToFront()
    const prompt = panel.getByPlaceholder(/Ask about/)
    await prompt.fill('How long does the cake bake?')
    await prompt.press('Enter')
    await waitForReply(panel, 0)
    await prompt.fill('What tabs do I have open?')
    await prompt.press('Enter')
    await waitForReply(panel, 2)
    const users = panel.locator('article').filter({ has: panel.locator('[data-message-actions="user"]') })

    await users.first().hover()
    await users.first().locator('[data-copy]').click()
    const clip = await panel.evaluate(() => navigator.clipboard.readText()).catch(e => String(e))
    check('your own message can be copied', clip === 'How long does the cake bake?', clip)

    // Branch from a response: a new chat with the chat up to and including that response.
    const firstAnswer = panel.locator('article').nth(1)
    await firstAnswer.hover()
    await firstAnswer.getByRole('button', { name: 'Branch in new chat' }).click()
    await panel.locator('[data-chat-title]').getByText(/^Branch · /).waitFor()
    const branched = await panel.locator('article').evaluateAll(a => a.map(x => x.innerText.split('\n')[0]))
    check('branch from a response copies the chat up to it', branched.length === 2 && /How long/.test(branched[0]), JSON.stringify(branched))

    // Branch from your message: the messages before it, and that message ready in the prompt.
    await panel.getByRole('button', { name: 'Toggle sidebar' }).click()
    await panel.locator('[data-recents]').getByText('How long does the cake bake?', { exact: true }).click()
    await users.nth(1).hover()
    await users.nth(1).getByRole('button', { name: 'Branch in new chat' }).click()
    await panel.locator('[data-chat-title]').getByText(/^Branch · /).waitFor()
    const userBranch = { count: await panel.locator('article').count(), draft: await prompt.inputValue() }
    check('branch from your message keeps what came before and puts it in the prompt', userBranch.count === 2 && userBranch.draft === 'What tabs do I have open?', JSON.stringify(userBranch))
    await prompt.fill('')

    // Edit the first message and send: it is replaced and everything after it is asked again.
    await panel.getByRole('button', { name: 'Toggle sidebar' }).click()
    await panel.locator('[data-recents]').getByText('How long does the cake bake?', { exact: true }).click()
    await users.first().hover()
    await users.first().getByRole('button', { name: 'Edit message' }).click()
    await panel.locator('[data-edit-message] textarea').fill('What tabs do I have open?')
    await panel.locator('[data-edit-message]').getByRole('button', { name: 'Send' }).click()
    await waitForReply(panel, 0)
    const after = await panel.locator('article').evaluateAll(a => a.map(x => x.innerText))
    check('edited message is resent and what came after is gone', after.length === 2 && /What tabs do I have open/.test(after[0]) && /tabs open/.test(after[1]), JSON.stringify(after.map(t => t.slice(0, 40))))
    // An unrenamed chat is named after its first message, so the edit renamed it.
    const stored = (await readStore()).chats.find(c => c.title === 'What tabs do I have open?' && !c.renamed)?.count ?? -1
    check('the edited chat is saved without the erased messages', stored === 2, String(stored))

    // Cancel leaves the message as it was.
    await users.first().hover()
    await users.first().getByRole('button', { name: 'Edit message' }).click()
    await panel.locator('[data-edit-message] textarea').fill('never sent')
    await panel.locator('[data-edit-message]').getByRole('button', { name: 'Cancel' }).click()
    check('cancelling an edit keeps the message', /What tabs do I have open/.test(await users.first().innerText()) && !(await panel.locator('[data-edit-message]').count()))

    // Retry asks again for that response.
    const before = await panel.locator('article').count()
    await panel.locator('article').last().hover()
    await panel.locator('article').last().getByRole('button', { name: 'Retry' }).click()
    await panel.waitForFunction(() => document.querySelector('[data-chat-status]')?.dataset.chatStatus !== 'ready', null, { timeout: 5000 }).catch(() => {})
    await panel.waitForFunction(() => document.querySelector('[data-chat-status]')?.dataset.chatStatus === 'ready', null, { timeout: 60000 })
    check('retry replaces the response', (await panel.locator('article').count()) === before && /tabs open/.test(await panel.locator('article').last().innerText()))

    // Export the chat: Markdown with each message, JSON with the messages as saved.
    const exported = {}
    for (const [format, name] of [['md', /Markdown/], ['json', /JSON/]]) {
      await panel.getByRole('button', { name: 'Export chat' }).click()
      const [file] = await Promise.all([panel.waitForEvent('download'), panel.getByRole('menuitem', { name }).click()])
      exported[format] = { name: file.suggestedFilename(), body: (await (await file.createReadStream()).toArray()).join('') }
    }
    const json = JSON.parse(exported.json.body)
    check('export as Markdown', exported.md.name === 'What tabs do I have open.md' && /^# What tabs do I have open\?/.test(exported.md.body) && /## You\n\nWhat tabs do I have open\?/.test(exported.md.body) && /> Tool `list_tabs` ran/.test(exported.md.body), exported.md.name)
    check('export as JSON', exported.json.name === 'What tabs do I have open.json' && json.title === 'What tabs do I have open?' && json.messages.length === 2, `${json.messages.length} messages`)

    // Scroll to the end stays above the prompt box, however tall it grows.
    for (const q of ['How long does the cake bake?', 'What tabs do I have open?']) {
      const n = await panel.locator('article').count()
      await prompt.fill(q); await prompt.press('Enter')
      await waitForReply(panel, n)
    }
    await panel.locator('[data-chat-scroll]').evaluate(el => el.scrollTo(0, 0))
    await prompt.fill(Array.from({ length: 9 }, (_, i) => `line ${i + 1}`).join('\n'))
    await panel.locator('[data-scroll-end]').waitFor({ timeout: 5000 })
    const end = await panel.locator('[data-scroll-end]').boundingBox()
    const box = await panel.locator('textarea').boundingBox()
    check('scroll-to-end button stays above a tall prompt box', end && box && end.y + end.height <= box.y, `${end && Math.round(end.y + end.height)} vs ${box && Math.round(box.y)}`)
    await panel.locator('[data-scroll-end]').click()
    const reached = await panel.waitForFunction(() => { const el = document.querySelector('[data-chat-scroll]'); return el.scrollHeight - el.scrollTop - el.clientHeight < 2 }, null, { timeout: 5000 }).then(() => true, () => false)
    check('scroll-to-end button scrolls to the end', reached)
    await prompt.fill('')
  }

  // Sessions persist: the open chat survives Settings and a panel close/reopen.
  {
    const lastAnswer = await panel.locator('article').last().innerText()
    await openSettings(panel)
    await closeSettings(panel)
    check('chat kept after visiting Settings', (await panel.locator('article').last().innerText()) === lastAnswer)
    const reopened = await ctx.newPage()
    await reopened.setViewportSize({ width: 420, height: 800 })
    await reopened.goto(`chrome-extension://${id}/sidepanel.html`)
    await reopened.locator('article').first().waitFor({ timeout: 10000 }).catch(() => {})
    check('closing and reopening the panel returns to the open chat, with its messages', (await reopened.locator('article').last().innerText().catch(() => '')) === lastAnswer)

    // The header: New chat and the sidebar toggle on the left, the chat's title and actions in the middle.
    const left = await reopened.locator('header button').evaluateAll(b => b.slice(0, 2).map(x => x.getAttribute('aria-label')))
    check('header starts with New chat, then the sidebar toggle', JSON.stringify(left) === '["New chat","Toggle sidebar"]', JSON.stringify(left))

    // Rename from the title's menu; the sidebar shows the new name.
    await reopened.getByRole('button', { name: 'Chat actions' }).click()
    await reopened.getByRole('menuitem', { name: 'Rename' }).click()
    await reopened.locator('input[data-rename-input]').fill('Shopping notes')
    await reopened.keyboard.press('Enter')
    await reopened.locator('[data-chat-title]').getByText('Shopping notes').waitFor()
    check('chat renamed from its title', (await reopened.locator('[data-chat-title]').innerText()).trim() === 'Shopping notes')

    // Pin it from the sidebar's row menu: it moves to Pinned.
    await reopened.getByRole('button', { name: 'Toggle sidebar' }).click()
    await reopened.getByRole('button', { name: /^Actions for Shopping notes, / }).click()
    await reopened.getByRole('menuitem', { name: 'Pin' }).click()
    await reopened.locator('[data-pinned]').getByText('Shopping notes').waitFor()
    check('pinned chat listed under Pinned', !(await reopened.locator('[data-recents]').getByText('Shopping notes').count()))

    // Delete asks first; Cancel keeps it, Delete removes it.
    const victim = (await reopened.locator('[data-recents] li').first().innerText()).trim()
    const victimRow = reopened.locator('[data-recents] li').first()
    await victimRow.hover()
    await victimRow.getByRole('button', { name: /^Actions for / }).click()
    await reopened.getByRole('menuitem', { name: 'Delete' }).click()
    await reopened.getByRole('button', { name: 'Cancel' }).click()
    const keptCount = await reopened.locator('[data-recents]').getByText(victim, { exact: true }).count()
    await reopened.getByRole('button', { name: 'Toggle sidebar' }).click().catch(() => {})
    if (!(await reopened.locator('[data-recents]').isVisible())) await reopened.getByRole('button', { name: 'Toggle sidebar' }).click()
    await victimRow.hover()
    await victimRow.getByRole('button', { name: /^Actions for / }).click()
    await reopened.getByRole('menuitem', { name: 'Delete' }).click()
    await reopened.locator('[data-confirm-delete]').click()
    await reopened.waitForFunction(([t, n]) => [...document.querySelectorAll('[data-recents] li')].filter(li => li.innerText.trim() === t).length === n - 1, [victim, keptCount])
    const stored = (await readStore()).chats.map(c => c.title)
    check('delete asks first, then removes the chat', keptCount >= 1 && stored.filter(t => t === victim).length === keptCount - 1, victim)

    // "New chat in Pinned": the next chat started there is pinned once it is saved.
    await reopened.getByRole('button', { name: 'New chat in Pinned' }).click()
    await recipe.bringToFront()
    await reopened.getByPlaceholder(/Ask about/).fill('How hot is the oven?')
    await reopened.getByPlaceholder(/Ask about/).press('Enter')
    await waitForReply(reopened, 0)
    const pins = (await readStore()).chats.filter(c => c.pinned).map(c => c.title)
    check('New chat in Pinned is pinned when saved', pins.includes('How hot is the oven?') && pins.includes('Shopping notes'), JSON.stringify(pins))

    // The prompt sizes itself again once the panel has a width (it loads before Chrome gives it one).
    // The one line is a draft the panel restores, as it is when Chrome reopens the side panel.
    await reopened.getByPlaceholder(/Ask about/).fill('one line')
    await reopened.waitForTimeout(400)
    await reopened.close()
    const narrow = await ctx.newPage()
    await narrow.setViewportSize({ width: 1, height: 720 })
    await narrow.goto(`chrome-extension://${id}/sidepanel.html`)
    await narrow.waitForFunction(() => document.querySelector('textarea')?.value === 'one line', null, { timeout: 10000 })
    await narrow.waitForTimeout(400)
    await narrow.setViewportSize({ width: 420, height: 720 })
    await narrow.waitForTimeout(400)
    check('one line stays one row after the panel opens', (await narrow.locator('textarea').evaluate(el => el.rows)) === 1)
    await narrow.getByPlaceholder(/Ask about/).fill('')
    await narrow.waitForTimeout(400)
    await narrow.close()

    // A message typed in a new chat survives closing the panel, and going temporary and back.
    await panel.locator('header').getByRole('button', { name: 'New chat', exact: true }).click()
    const typedIn = await panel.locator('[data-chat-id]').getAttribute('data-chat-id')
    await panel.getByPlaceholder(/Ask about/).fill('half-typed question')
    // Both writes are queued: wait for storage to have this chat open with its draft, not a fixed time.
    for (let i = 0; i < 200; i++) {
      const s = await sw.evaluate(async id => { const a = await chrome.storage.local.get(['openChat', `draft:${id}`]); return a.openChat === id && a[`draft:${id}`] === 'half-typed question' }, typedIn)
      if (s) break
      await panel.waitForTimeout(50)
    }
    const again = await ctx.newPage()
    await again.goto(`chrome-extension://${id}/sidepanel.html`)
    const restored = await again.waitForFunction(() => document.querySelector('textarea')?.value === 'half-typed question', null, { timeout: 10000 }).then(() => true, () => false)
    check('typed message survives closing the panel', restored, await again.getByPlaceholder(/Ask about/).inputValue().catch(() => ''))
    await again.close()

    // A temporary chat starts empty, is answered but never saved, and the panel does not come back to it.
    await recipe.bringToFront()
    await panel.getByRole('button', { name: 'Temporary chat' }).click()
    await panel.locator('[data-temporary-chat]').waitFor()
    check('going temporary clears the message box', (await panel.getByPlaceholder(/Ask about/).inputValue()) === '')
    const before = (await readStore()).chats.length
    const prompt = panel.getByPlaceholder(/Ask about/)
    await prompt.fill('How long does the cake bake?')
    await prompt.press('Enter')
    const temp = await waitForReply(panel, 0)
    const saved = await readStore()
    check('temporary chat answers but is not saved', /38/.test(await temp.innerText()) && saved.chats.length === before && !saved.chats.some(c => c.draft && c.draft !== 'half-typed question'), `${saved.chats.length} saved`)
    await panel.screenshot({ path: `${out}/12-temporary.png`, timeout: 5000 }).catch(() => {})
    // Reopening the panel never lands in a temporary chat.
    const fresh = await ctx.newPage()
    await fresh.goto(`chrome-extension://${id}/sidepanel.html`)
    await fresh.getByRole('button', { name: 'Temporary chat' }).waitFor()
    check('reopening the panel leaves the temporary chat behind', (await fresh.getByPlaceholder(/Ask about/).inputValue()) === 'half-typed question' && !(await fresh.locator('[data-temporary-chat]').count()))
    await fresh.close()
    await panel.getByRole('button', { name: 'Leave temporary chat' }).click()
    // The draft is read after the chat view mounts (it is checked against the lock first): wait for it.
    const draftBack = await panel.waitForFunction(() => document.querySelector('textarea')?.value === 'half-typed question', null, { timeout: 5000 }).then(() => true, () => false)
    check('leaving temporary chat restores the chat and what was typed', draftBack && !(await panel.locator('article').count()), await panel.getByPlaceholder(/Ask about/).inputValue())
  }
  await panel.getByRole('button', { name: 'Toggle sidebar' }).click()
  await panel.waitForTimeout(500)
  await panel.screenshot({ path: `${out}/07-history.png`, timeout: 5000 }).catch(() => {}) // headless capture of the open slideover sometimes hangs; it is a debugging aid only
} catch (e) {
  check('run completed', false, e.message.split('\n')[0])
  await ctx.pages().at(-1)?.screenshot({ path: `${out}/error.png` }).catch(() => {})
} finally {
  await ctx.close(); server.close(); mock?.server.close(); mcp.server.close(); rmSync(profile, { recursive: true, force: true })
  writeFileSync(`${out}/results.json`, JSON.stringify(results, null, 2))
  process.exitCode = results.every(r => r.ok) ? 0 : 1
}
