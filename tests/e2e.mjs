// Loads dist/ into a throwaway Chromium and drives the side panel.
// With no settings it runs against tests/mock-provider.mjs, so no API key is needed.
// Against a real provider: CA_BASE_URL=https://…/v1 CA_KEY=… CA_MODELS=model-a,model-b node tests/e2e.mjs
import { chromium } from 'playwright-core'
import { startMockProvider } from './mock-provider.mjs'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const dist = resolve(import.meta.dirname, '../dist')
const out = resolve(import.meta.dirname, '../.probe')
const exe = process.env.CA_CHROME ?? `${process.env.HOME}/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome`
const mock = process.env.CA_BASE_URL ? null : await startMockProvider()
const baseUrl = process.env.CA_BASE_URL ?? mock.url, key = process.env.CA_KEY ?? 'mock-key-not-secret'
const models = (process.env.CA_MODELS ?? (mock ? 'demo-claude,demo-gpt' : '')).split(',').filter(Boolean)
if (!models.length) throw new Error('Set CA_MODELS when CA_BASE_URL is set')

// Two local pages with known content so answers can be checked exactly.
const pages = {
  '/recipe': '<title>Lemon Cake Recipe</title><main><h1>Lemon Cake</h1><p>Bake at 175 C for 38 minutes. Uses 3 lemons and 200 g sugar.</p></main>',
  '/invoice': '<title>Invoice 7731</title><main><h1>Invoice 7731</h1><p>Total due: $4,210.55 by March 9.</p><div style="background:#c026d3;color:white;padding:40px;font-size:40px">PAID</div></main>'
}
const server = createServer((req, res) => { res.setHeader('content-type', 'text/html'); res.end(pages[req.url] ?? 'not found') })
await new Promise(r => server.listen(0, '127.0.0.1', r))
const origin = `http://127.0.0.1:${server.address().port}`

const profile = mkdtempSync(join(tmpdir(), 'ca-e2e-'))
const ctx = await chromium.launchPersistentContext(profile, {
  executablePath: exe, headless: true, viewport: { width: 1200, height: 800 },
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
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`) }
try {
  const sw = ctx.serviceWorkers()[0] ?? await ctx.waitForEvent('serviceworker')
  const id = new URL(sw.url()).host

  const invoice = await ctx.newPage(); await invoice.goto(`${origin}/invoice`)
  const recipe = await ctx.newPage(); await recipe.goto(`${origin}/recipe`)
  await recipe.bringToFront()

  // The side panel is a normal extension page; open it in its own window so the tab under test stays active.
  const panel = await ctx.newPage()
  await panel.setViewportSize({ width: 420, height: 800 })
  await panel.goto(`chrome-extension://${id}/sidepanel.html`)
  await recipe.bringToFront()

  // First run opens settings.
  await panel.getByText('Providers').waitFor()
  await panel.screenshot({ path: `${out}/01-settings-empty.png` })
  check('first run shows settings', true)

  await panel.getByRole('button', { name: 'Add' }).click()
  await panel.getByRole('menuitem', { name: 'Custom / gateway' }).click()
  await panel.getByPlaceholder('My gateway').fill('Test gateway')
  await panel.getByPlaceholder('https://api.openai.com/v1').fill(baseUrl)
  await panel.getByPlaceholder('sk-…').fill(key)
  await panel.screenshot({ path: `${out}/02-provider-form.png` })
  await panel.getByRole('button', { name: 'Save' }).click()
  await panel.getByText('Test gateway').first().waitFor()
  const keyShown = await panel.locator(`text=${key.slice(-8)}`).count()
  check('provider saved, key not displayed', keyShown === 0)
  const stored = await sw.evaluate(async () => {
    const l = await chrome.storage.local.get(null); return { hasKey: Object.keys(l.keys ?? {}).length, providers: l.settings?.providers?.length, modelCaches: Object.keys(l).filter(k => k.startsWith('models:')).length }
  })
  check('key in chrome.storage.local, models cached', stored.hasKey === 1 && stored.providers === 1 && stored.modelCaches === 1, JSON.stringify(stored))
  await panel.screenshot({ path: `${out}/03-settings-saved.png` })

  await panel.getByRole('button', { name: 'Back' }).click()
  await panel.getByText('What can I help with?').waitFor()

  for (const [i, model] of models.entries()) {
    if (i > 0) await panel.getByRole('button', { name: 'New chat' }).click()
    await recipe.bringToFront()
    // Pick the model from the discovered list.
    await panel.getByRole('button', { name: i === 0 ? 'Choose model' : models[i - 1] }).click()
    const count = await panel.getByText(/models discovered/).textContent()
    if (i === 0) {
      await panel.screenshot({ path: `${out}/04-model-picker.png` })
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
    await panel.screenshot({ path: `${out}/05-${i}-attached.png` })
    await prompt.press('Enter')
    reply = await waitForReply(panel, 2)
    answer = await reply.innerText()
    const tools = await reply.locator('button').allInnerTexts()
    check(`[${model}] reads attached tab`, /4,?210\.55/.test(answer), answer.replace(/\s+/g, ' ').slice(0, 160))
    const shot = tools.some(t => /screenshot/i.test(t))
    check(`[${model}] ${mock ? 'took screenshot' : 'sees screenshot'}`, shot && (mock || (/PAID/i.test(answer) && /(purple|magenta|fuchsia|pink|violet)/i.test(answer))), tools.join(' | ').slice(0, 120))
    const active = await sw.evaluate(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.title)
    await panel.screenshot({ path: `${out}/06-${i}-answer.png` })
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

  const chats = await sw.evaluate(async () => (await chrome.storage.local.get('chats')).chats?.length ?? 0)
  check('chats saved to history', chats === models.length, `${chats} saved`)
  await panel.getByRole('button', { name: 'Chat history' }).click()
  await panel.waitForTimeout(500)
  await panel.screenshot({ path: `${out}/07-history.png` })
} catch (e) {
  check('run completed', false, e.message.split('\n')[0])
  await ctx.pages().at(-1)?.screenshot({ path: `${out}/error.png` }).catch(() => {})
} finally {
  await ctx.close(); server.close(); mock?.server.close(); rmSync(profile, { recursive: true, force: true })
  writeFileSync(`${out}/results.json`, JSON.stringify(results, null, 2))
  process.exitCode = results.every(r => r.ok) ? 0 : 1
}
