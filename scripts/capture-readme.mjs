// Captures the README screenshots from the real extension UI, driven against the mock provider
// with sample pages and sample vault values. Writes originals to docs/screenshots/ and fitted previews to
// docs/readme/screenshots/. Run after `pnpm build`.
import { chromium } from 'playwright-core'
import { createServer } from 'node:http'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { startMockProvider } from '../tests/mock-provider.mjs'
import { closeSettings, openSettings, settingsSection } from '../tests/settings-nav.mjs'

const root = resolve(import.meta.dirname, '..')
const dist = join(root, 'dist')
const shots = join(root, 'docs/screenshots'), previews = join(root, 'docs/readme/screenshots')
mkdirSync(shots, { recursive: true }); mkdirSync(previews, { recursive: true })
const exe = process.env.CA_CHROME ?? `${process.env.HOME}/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome`

// Sample pages: fictional content, labeled as such in the README.
const style = 'font-family:system-ui;max-width:640px;margin:40px auto;line-height:1.5'
const pages = {
  '/trip': `<title>Lisbon weekend itinerary</title><main style="${style}"><h1>Lisbon weekend itinerary</h1>
    <p>Friday: arrive 14:20, check in at Casa Alfama, dinner at Taberna da Rua.</p>
    <p>Saturday: tram 28 at 9:00, Belém tower 11:30, LX Factory in the afternoon.</p>
    <p>Sunday: Sintra day trip, train from Rossio 8:41, back by 19:00.</p>
    <p>Budget: about 420 EUR per person, excluding flights.</p></main>`,
  '/release': `<title>Release notes 2.4</title><main style="${style}"><h1>Release notes 2.4</h1>
    <p>New: offline mode for saved boards.</p><p>Fixed: CSV export drops the last row.</p><p>Changed: minimum browser is now Chrome 116.</p></main>`,
  '/team': `<title>Design team chat</title><main style="${style}"><h1># design-team</h1>
    <p><b>Sam:</b> Can someone post the Lisbon itinerary for the offsite?</p>
    <div contenteditable="true" role="textbox" aria-label="Message #design-team" style="border:1px solid #ccc;padding:8px;min-height:2em"></div></main>`,
  '/docs': `<title>Getting started — Sample docs</title><main style="${style}"><h1>Getting started</h1><p>Install the CLI and run init.</p></main>`
}
const site = createServer((q, r) => { r.setHeader('content-type', 'text/html; charset=utf-8'); r.end(pages[q.url] ?? '') })
await new Promise(r => site.listen(0, '127.0.0.1', r))
const origin = `http://127.0.0.1:${site.address().port}`
const mock = await startMockProvider()

const profile = mkdtempSync(join(tmpdir(), 'ca-capture-'))
const ctx = await chromium.launchPersistentContext(profile, {
  executablePath: exe, headless: true, colorScheme: process.env.CA_THEME ?? 'light',
  args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`, '--headless=new']
})
const W = 400, H = 720
async function shot(page, name) {
  await page.waitForTimeout(400)
  await page.screenshot({ path: join(shots, `${name}.png`) })
  // Fit each capture onto the same canvas for the README row (whole capture, no stretching).
  execFileSync('convert', [join(shots, `${name}.png`), '-resize', '360x648', '-background', '#f4f4f5', '-gravity', 'center', '-extent', '380x668', join(previews, `${name}.png`)])
  console.log('captured', name)
}
async function reply(panel, n) {
  await panel.waitForFunction(c => document.querySelectorAll('article').length > c, n)
  await panel.waitForFunction(() => document.querySelector('[data-chat-status]')?.dataset.chatStatus === 'ready')
}
try {
  const sw = ctx.serviceWorkers()[0] ?? await ctx.waitForEvent('serviceworker')
  const id = new URL(sw.url()).host
  for (const p of ['/release', '/docs', '/team', '/trip']) await (await ctx.newPage()).goto(origin + p)
  const trip = ctx.pages().at(-1)
  const panel = await ctx.newPage()
  await panel.setViewportSize({ width: W, height: H })
  await panel.goto(`chrome-extension://${id}/sidepanel.html`)

  // Settings with a provider being added.
  await panel.getByRole('button', { name: 'Add provider' }).click()
  await panel.getByRole('menuitem', { name: 'Custom / gateway' }).click()
  await panel.getByPlaceholder('My gateway').fill('Local test server')
  await panel.getByPlaceholder('https://api.openai.com/v1').fill(mock.url)
  await panel.getByPlaceholder('sk-…').fill('sk-sample-key-0000')
  await shot(panel, 'settings')
  await panel.getByRole('button', { name: 'Save', exact: true }).click()
  await panel.getByText('Local test server').first().waitFor()

  // The vault: an Env entry and a remembered Secret (sample values; a Secret is never shown again).
  await settingsSection(panel, 'vault')
  await panel.getByRole('button', { name: 'Add vault entry' }).click()
  await panel.getByPlaceholder('LOGIN_PASSWORD').fill('DOCS_URL')
  await panel.getByRole('radio', { name: /^Env/ }).click()
  await panel.getByPlaceholder('https://example.test').fill('https://docs.example.test')
  await panel.getByRole('button', { name: 'Save', exact: true }).click()
  await panel.locator('[data-settings-screen="vault"]').waitFor()
  await panel.getByRole('button', { name: 'Add vault entry' }).click()
  await panel.getByPlaceholder('LOGIN_PASSWORD').fill('LOGIN_PASSWORD')
  await panel.locator('input[data-vault-secret-input]').fill('sample-password-0000')
  await panel.getByRole('switch', { name: 'Remember on this device' }).click()
  await panel.getByRole('button', { name: 'Save', exact: true }).click()
  await panel.locator('[data-settings-screen="vault"]').waitFor()

  // Passphrase on, with chat history encrypted too (sample passphrase in a throwaway profile).
  await settingsSection(panel, 'passphrase')
  await panel.getByRole('button', { name: 'Set passphrase' }).click()
  for (const sel of ['[data-lock-new]', '[data-lock-confirm]']) await panel.locator(`${sel} input, input${sel}`).first().fill('sample passphrase')
  await panel.locator('[data-lock-form]').getByRole('button', { name: 'Set passphrase' }).click()
  await panel.locator('[data-passphrase][data-lock-state="unlocked"]').waitFor({ timeout: 30000 })
  await panel.locator('[data-lock-form]').waitFor({ state: 'detached' })
  const chatsSwitch = panel.locator('[data-lock-chats]').getByRole('switch')
  await chatsSwitch.click()
  await panel.waitForFunction(() => document.querySelector('[data-lock-chats] [role="switch"]')?.getAttribute('aria-checked') === 'true')
  await shot(panel, 'passphrase')
  await settingsSection(panel, 'vault')
  await panel.locator('[data-settings-row^="vault:"]').filter({ hasText: 'Encrypted' }).waitFor()
  await shot(panel, 'vault')
  await panel.getByRole('button', { name: 'Back' }).click()
  await panel.locator('[data-settings-screen="index"]').waitFor()
  await shot(panel, 'settings-index')
  await closeSettings(panel)
  await trip.bringToFront()

  // Model picker with discovered models.
  await panel.getByRole('button', { name: 'Choose model' }).click()
  await panel.getByRole('option', { name: /^demo-claude/ }).waitFor()
  await shot(panel, 'models')
  await panel.getByRole('option', { name: /^demo-claude/ }).click()

  // Ask about the current tab.
  const prompt = panel.getByPlaceholder(/Ask about this tab/)
  await prompt.fill('Summarize this itinerary')
  await prompt.press('Enter')
  await reply(panel, 0)
  await trip.bringToFront()

  // Attach another tab with @ and ask about it.
  await panel.getByRole('button', { name: 'Attach tabs' }).click()
  await panel.getByRole('option', { name: /Release notes 2\.4/ }).click()
  await panel.keyboard.press('Escape')
  await prompt.fill('What changed in the attached release notes? Check how the page looks too.')
  await shot(panel, 'attach-tab')
  await prompt.press('Enter')
  await reply(panel, 2)
  await trip.bringToFront()
  // One capture for both: the current-tab answer above, the attached tab and screenshot answer below.
  // The panel is made tall enough for both, then put back.
  await panel.setViewportSize({ width: W, height: 1040 })
  await panel.locator('[data-chat-scroll]').evaluate(el => el.scrollTo(0, 0))
  await shot(panel, 'answer')
  await panel.setViewportSize({ width: W, height: H })

  // Saved sessions: a second chat, then the history panel listing both.
  await panel.locator('header').getByRole('button', { name: 'New chat', exact: true }).click()
  await prompt.fill('What tabs do I have open?')
  await prompt.press('Enter')
  await reply(panel, 0)
  // Pin the first chat so the sidebar shows both sections.
  await panel.getByRole('button', { name: 'Toggle sidebar' }).click()
  await panel.getByRole('button', { name: /^Actions for Summarize this itinerary, / }).click()
  await panel.getByRole('menuitem', { name: 'Pin' }).click()
  await panel.locator('[data-pinned]').getByText('Summarize this itinerary').waitFor()
  await panel.getByRole('button', { name: /^Actions for What tabs do I have open\?, / }).click()
  await shot(panel, 'sessions')
  await panel.keyboard.press('Escape')
  await panel.locator('[data-recents]').getByText('Summarize this itinerary').click().catch(() => {})
  await panel.keyboard.press('Escape')
  await panel.locator('[data-recents], [data-pinned]').first().waitFor({ state: 'hidden' })

  // Acting on a page in Auto: typing and sending pauses with the reason; the permission menu is open.
  const team = ctx.pages().find(p => p.url().endsWith('/team'))
  await team.bringToFront()
  await panel.locator('header').getByRole('button', { name: 'New chat', exact: true }).click()
  await prompt.fill('Type "Itinerary: Fri arrive 14:20, Sat tram 28 at 9:00, Sun Sintra day trip." into the message and send')
  await prompt.press('Enter')
  await panel.locator('[data-input-confirm] [data-paused-reason]').waitFor()
  await panel.setViewportSize({ width: W, height: 1040 })
  await panel.getByRole('button', { name: 'Permission mode' }).click()
  await panel.getByRole('menuitemcheckbox', { name: /Full access/ }).waitFor()
  await shot(panel, 'act')
  await panel.keyboard.press('Escape')
  await panel.setViewportSize({ width: W, height: H })
} finally {
  await ctx.close(); site.close(); mock.server.close(); rmSync(profile, { recursive: true, force: true })
}
