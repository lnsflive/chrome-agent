// Settings in the side panel: the sidebar entry, the index and its sections, Back and Escape,
// focus and scroll restore, editor drafts, narrow and wide panels, light and dark, long histories,
// and that the chat underneath keeps streaming, its draft and temporary state.
// Run after `pnpm build`: node tests/e2e-settings.mjs. Screenshots go to .probe/settings/.
import { chromium } from 'playwright-core'
import { replies, startMockMcp, startMockProvider } from './mock-provider.mjs'
import { closeSettings, openSettings, settingsSection } from './settings-nav.mjs'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const dist = resolve(import.meta.dirname, '../dist')
const out = resolve(import.meta.dirname, '../.probe/settings')
mkdirSync(out, { recursive: true })
const exe = process.env.CA_CHROME ?? `${process.env.HOME}/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome`
const mock = await startMockProvider()
const mcp = await startMockMcp()
const profile = mkdtempSync(join(tmpdir(), 'ca-settings-'))
const ctx = await chromium.launchPersistentContext(profile, {
  executablePath: exe, headless: true, colorScheme: 'light',
  args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`, '--headless=new']
})

const results = []
const check = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail && !ok ? ' — ' + String(detail).replace(/\s+/g, ' ').slice(0, 240) : ''}`) }
async function until(what, fn, timeout = 15000) {
  const end = Date.now() + timeout
  for (;;) {
    const v = await fn().catch(() => false)
    if (v) return v
    if (Date.now() > end) throw new Error(`timed out: ${what}`)
    await new Promise(r => setTimeout(r, 50))
  }
}
const shot = (page, name) => page.waitForTimeout(250).then(() => page.screenshot({ path: join(out, `${name}.png`) }))
const screenOf = page => page.locator('[data-settings]').getAttribute('data-settings-screen')
const focused = page => page.evaluate(() => {
  const el = document.activeElement
  return el?.dataset.settingsRow ?? el?.getAttribute('aria-label') ?? el?.textContent?.trim() ?? ''
})
// Focus that settles a moment after a screen changes (a saved row renders once storage reports it).
const focusIs = (page, want) => until('focus', async () => (await focused(page)) === want, 3000).then(() => true, () => false)
const prompt = page => page.getByPlaceholder(/Ask about|Add a provider/)
// Nothing wider than the panel: no sideways scroll on the page or in the Settings body.
const fits = page => page.evaluate(() => {
  const doc = document.scrollingElement, body = document.querySelector('[data-settings] > div.overflow-y-auto')
  return doc.scrollWidth <= doc.clientWidth && (!body || body.scrollWidth <= body.clientWidth)
})
// A control is fully inside the viewport, not cut off or pushed below the fold. Waits out the
// drawer's slide-in, which starts off screen.
const inView = (page, locator) => until('in view', async () => {
  const box = await locator.boundingBox(), vp = page.viewportSize()
  return !!box && box.x >= 0 && box.y >= 0 && box.x + box.width <= vp.width + 0.5 && box.y + box.height <= vp.height + 0.5
}, 3000).catch(() => false)

let sw, extId
async function openPanel(width = 420) {
  const page = await ctx.newPage()
  await page.setViewportSize({ width, height: 720 })
  await page.goto(`chrome-extension://${extId}/sidepanel.html`)
  await page.locator('[data-chat-id], [data-chat-status], [data-settings]').first().waitFor()
  return page
}

try {
  sw = ctx.serviceWorkers()[0] ?? await ctx.waitForEvent('serviceworker')
  extId = new URL(sw.url()).host

  // --- 1. First run: Providers with Add, a path to the index and to the chat ------------------------
  const one = await openPanel()
  await one.locator('[data-settings-screen="providers"]').waitFor()
  check('first run: opens Settings on Providers with Add visible', await one.getByRole('button', { name: 'Add provider' }).isVisible() && await one.locator('[data-settings-empty]').isVisible())
  await shot(one, '01-first-run-providers')
  await one.getByRole('button', { name: 'Back' }).click()
  check('first run: Back reaches the Settings index', (await screenOf(one)) === 'index')
  const rows = await one.locator('[data-settings-row]').evaluateAll(els => els.map(e => e.dataset.settingsRow))
  check('index: lists Providers, MCP servers, Permissions, Vault, Passphrase and Instructions', JSON.stringify(rows) === '["providers","mcp","permissions","vault","passphrase","instructions"]', JSON.stringify(rows))
  check('index: shows the permission mode as text', /Auto/.test(await one.locator('[data-settings-row="permissions"]').innerText()))
  await shot(one, '02-index-empty')
  await one.getByRole('button', { name: 'Back' }).click()
  await one.locator('[data-settings]').waitFor({ state: 'detached' })
  check('first run: Back from the index reaches the chat', await prompt(one).isVisible())
  check('chat header has no Settings button', (await one.locator('header').getByRole('button', { name: 'Settings' }).count()) === 0)

  // --- 2. Providers: add from the section, the row names its entry ----------------------------------
  await openSettings(one, 'providers')
  await one.getByRole('button', { name: 'Add provider' }).click()
  await one.getByRole('menuitem', { name: 'Custom / gateway' }).click()
  check('a new screen focuses its heading', (await focused(one)) === 'Add provider', await focused(one))
  await one.getByPlaceholder('My gateway').fill('Example gateway with a deliberately long name for wrapping')
  await one.getByPlaceholder('https://api.openai.com/v1').fill(mock.url)
  await one.getByPlaceholder('sk-…').fill('mock-key-not-secret')
  await shot(one, '04-provider-editor')
  await one.getByRole('button', { name: 'Save', exact: true }).click()
  await one.locator('[data-settings-screen="providers"]').waitFor()
  const row = one.getByRole('button', { name: 'Edit Example gateway with a deliberately long name for wrapping' })
  check('providers: a saved provider is a row named after it', await row.isVisible())
  const providerId = async () => sw.evaluate(async () => Object.values(await chrome.storage.local.get(null)).find(v => v && v.baseUrl && /^Example gateway/.test(v.name))?.id)
  check('provider add: focus lands on the saved provider\'s row', await focusIs(one, `provider:${await providerId()}`), await focused(one))
  await shot(one, '03-providers')

  // Back on a changed editor asks; Keep editing keeps the edit; Escape closes only the dialog.
  await row.click()
  await one.getByPlaceholder('My gateway').fill('Changed name')
  await one.getByRole('button', { name: 'Back' }).click()
  await one.getByRole('dialog', { name: 'Discard changes?' }).waitFor()
  await shot(one, '05-discard-dialog')
  await one.getByRole('button', { name: 'Keep editing' }).click()
  check('dirty editor: Keep editing keeps the typed change', (await one.getByPlaceholder('My gateway').inputValue()) === 'Changed name')
  await one.keyboard.press('Escape')
  await one.getByRole('dialog', { name: 'Discard changes?' }).waitFor()
  await one.keyboard.press('Escape')
  await one.getByRole('dialog').waitFor({ state: 'detached' })
  check('Escape closes the dialog first and stays in the editor', (await screenOf(one)) === 'provider' && (await one.getByPlaceholder('My gateway').inputValue()) === 'Changed name')
  await one.getByRole('button', { name: 'Back' }).click()
  await one.locator('[data-confirm-discard]').click()
  await one.locator('[data-settings-screen="providers"]').waitFor()
  await one.getByRole('dialog').waitFor({ state: 'detached' })
  const names = await sw.evaluate(async () => Object.entries(await chrome.storage.local.get(null)).filter(([k]) => k.startsWith('provider:')).map(([, v]) => v.name))
  check('dirty editor: Discard returns to the list with nothing stored', await row.isVisible() && !names.includes('Changed name'), JSON.stringify(names))
  check('Back restores focus to the row that opened the editor', /^provider:/.test(await focused(one)), await focused(one))
  await row.click()
  await one.getByPlaceholder('My gateway').fill('Changed again')
  await one.getByRole('button', { name: 'Cancel' }).click()
  check('Cancel discards without asking', (await screenOf(one)) === 'providers' && !(await one.getByRole('dialog').count()))
  check('Cancel returns focus to the row that opened the editor', /^provider:/.test(await focused(one)), await focused(one))

  // Editing saves under a fresh id: focus follows the record to its new row. A long list is seeded
  // first so the row has to be scrolled into view.
  const before = await providerId()
  await one.setViewportSize({ width: 420, height: 360 })
  await sw.evaluate(async () => {
    const set = {}
    for (let i = 0; i < 12; i++) set[`provider:aaa-${i}`] = { id: `aaa-${i}`, name: `Sample provider ${i + 1}`, baseUrl: `https://provider-${i + 1}.example.test/v1`, remember: true }
    await chrome.storage.local.set(set)
  })
  await one.getByText('Sample provider 12').waitFor()
  await row.click()
  await one.getByPlaceholder('My gateway').fill('Example gateway with a deliberately long name for wrapping')
  await one.getByRole('button', { name: 'Save', exact: true }).click()
  await one.locator('[data-settings-screen="providers"]').waitFor()
  const after = await providerId()
  const rowAfter = one.locator(`[data-settings-row="provider:${after}"]`)
  check('provider edit: focus lands on the saved row under its new id', after !== before && await focusIs(one, `provider:${after}`), `${before} → ${after}, focused ${await focused(one)}`)
  check('provider edit: the focused row is scrolled into view', await inView(one, rowAfter))
  await sw.evaluate(async () => chrome.storage.local.remove([...Array(12).keys()].map(i => `provider:aaa-${i}`)))
  await one.getByText('Sample provider 12').waitFor({ state: 'detached' })
  await one.setViewportSize({ width: 420, height: 720 })

  // Escape over an open menu closes the menu, then goes Back.
  await one.getByRole('button', { name: 'Add provider' }).click()
  await one.getByRole('menuitem', { name: 'OpenAI' }).waitFor()
  await one.keyboard.press('Escape')
  await one.getByRole('menuitem', { name: 'OpenAI' }).waitFor({ state: 'detached' })
  check('Escape closes an open menu without leaving the section', (await screenOf(one)) === 'providers')
  await one.keyboard.press('Escape')
  await until('back on index', async () => (await screenOf(one)) === 'index')
  check('Escape then goes Back, focusing the Providers row', (await focused(one)) === 'providers', await focused(one))

  // --- 3. Keyboard only through the index -----------------------------------------------------------
  await one.keyboard.press('ArrowDown').catch(() => {})
  await one.locator('[data-settings-row="mcp"]').focus()
  await one.keyboard.press('Enter')
  await one.locator('[data-settings-screen="mcp"]').waitFor()
  check('keyboard: Enter on a row opens its section', true)
  await one.keyboard.press('Shift+Tab')
  check('keyboard: Shift+Tab from the heading reaches Back', (await focused(one)) === 'Back', await focused(one))
  await one.keyboard.press('Tab')
  check('keyboard: Tab from Back reaches the section action', (await focused(one)) === 'Add MCP server', await focused(one))
  await one.keyboard.press('Enter')
  await one.getByPlaceholder('my-service').waitFor()
  await one.getByPlaceholder('my-service').fill('notes')
  await one.getByPlaceholder('https://example.com/mcp').fill(mcp.url)
  await one.getByPlaceholder('Optional').fill(mcp.token)
  await one.getByPlaceholder('Optional').press('Enter')
  await one.locator('[data-settings-screen="mcp"]').waitFor()
  check('keyboard: Enter in the editor saves and returns to the list', await one.getByRole('button', { name: 'Edit notes' }).isVisible() && /2 tools/.test(await one.getByRole('button', { name: 'Edit notes' }).innerText()))
  const mcpId = () => sw.evaluate(async () => Object.entries(await chrome.storage.local.get(null)).find(([k]) => k.startsWith('mcp:'))?.[1]?.id)
  check('MCP add: focus lands on the saved server\'s row', await focusIs(one, `mcp:${await mcpId()}`), await focused(one))
  {
    const was = await mcpId()
    await one.getByRole('button', { name: 'Edit notes' }).click()
    const allowAll = one.getByRole('switch', { name: 'Run all tools without asking' })
    check('MCP editor: the permission note defers to the permission mode', /Tools follow your permission mode\. You can also allow individual tools from their confirmation card\./.test(await one.locator('[data-settings]').innerText()))
    await allowAll.click()
    await one.getByRole('button', { name: 'Save', exact: true }).click()
    await one.locator('[data-settings-screen="mcp"]').waitFor()
    const now = await mcpId()
    check('MCP edit: focus lands on the saved row under its new id', now !== was && await focusIs(one, `mcp:${now}`), `${was} → ${now}, focused ${await focused(one)}`)
    await one.getByRole('button', { name: 'Edit notes' }).click()
    await allowAll.click()
    await one.getByRole('button', { name: 'Save', exact: true }).click()
    await one.locator('[data-settings-screen="mcp"]').waitFor()
  }
  await shot(one, '06-mcp')

  // A failed connection keeps the editor open with an announced error.
  await one.getByRole('button', { name: 'Edit notes' }).click()
  await one.getByPlaceholder('Optional').fill('wrong-token')
  await one.getByRole('button', { name: 'Save', exact: true }).click()
  await one.locator('[data-editor-error]').waitFor()
  check('editor: a failed connection shows an alert and keeps the editor', (await one.locator('[data-editor-error]').getAttribute('role')) === 'alert' && (await screenOf(one)) === 'mcp-server')
  check('editor: the error never shows the typed token', !/wrong-token/.test(await one.locator('[data-editor-error]').innerText()))
  await shot(one, '07-mcp-error')
  await one.getByRole('button', { name: 'Cancel' }).click()

  // --- 4. Permissions: the same setting as the composer, explained ----------------------------------
  await settingsSection(one, 'permissions')
  check('permissions: empty Always allowed state', await one.locator('[data-allowed-empty]').isVisible())
  await one.getByRole('radio', { name: /Manual/ }).click()
  await until('mode stored', async () => (await sw.evaluate(async () => (await chrome.storage.local.get('pref:permissionMode'))['pref:permissionMode'])) === 'manual')
  await shot(one, '08-permissions')
  await one.getByRole('button', { name: 'Back' }).click()
  check('permissions: the index shows the new mode', /Manual/.test(await one.locator('[data-settings-row="permissions"]').innerText()))
  await closeSettings(one)
  check('permissions: the composer picker shows the mode chosen in Settings', (await one.locator('[data-permission-mode]').getAttribute('data-permission-mode')) === 'manual')
  await one.getByRole('button', { name: 'Permission mode' }).click()
  await one.getByRole('menuitemcheckbox', { name: /Auto/ }).click()
  await one.keyboard.press('Escape')
  await openSettings(one, 'permissions')
  check('permissions: Settings shows the mode chosen in the composer', (await one.getByRole('radio', { name: /Auto/ }).getAttribute('aria-checked')) === 'true')

  // --- 5. Instructions: explicit save, Discard -------------------------------------------------------
  await settingsSection(one, 'instructions')
  const box = one.getByPlaceholder(/Added to every conversation/)
  check('instructions: Save is disabled until something changes', await one.getByRole('button', { name: 'Save', exact: true }).isDisabled())
  await box.fill('Answer briefly, in plain words.')
  await shot(one, '09-instructions')
  await one.getByRole('button', { name: 'Save', exact: true }).click()
  await until('instructions stored', async () => (await sw.evaluate(async () => (await chrome.storage.local.get('pref:systemPrompt'))['pref:systemPrompt'])) === 'Answer briefly, in plain words.')
  await box.fill('Something else')
  await one.getByRole('button', { name: 'Discard' }).click()
  check('instructions: Discard returns to the saved text', (await box.inputValue()) === 'Answer briefly, in plain words.')
  await one.getByRole('button', { name: 'Back' }).click()
  check('index: Instructions shows On once set', /On/.test(await one.locator('[data-settings-row="instructions"]').innerText()))
  await shot(one, '10-index')
  await closeSettings(one)
  check('leaving Settings focuses the sidebar toggle', (await focused(one)) === 'Toggle sidebar', await focused(one))

  // --- 6. Long history: the sidebar footer stays put ------------------------------------------------
  await sw.evaluate(async () => {
    const set = {}
    for (let i = 0; i < 60; i++) {
      const id = `seed-${i}`, rev = 'r1'
      set[`meta:${id}`] = { rev, base: null, updatedAt: Date.now() - i * 60000, model: 'demo-claude', title: `Sample chat ${i + 1}` }
      set[`chat:${id}:${rev}`] = { base: null, messages: [{ id: `m${i}`, role: 'user', parts: [{ type: 'text', text: `Sample question ${i + 1}` }] }] }
    }
    await chrome.storage.local.set(set)
  })
  await one.getByRole('button', { name: 'Toggle sidebar' }).click()
  await one.locator('[data-recents]').getByText('Sample chat 60').waitFor()
  const footer = one.locator('[data-sidebar-settings]')
  check('long history: Settings is visible at the foot of the sidebar', await inView(one, footer))
  check('sidebar: exactly one Settings entry', (await one.getByRole('button', { name: 'Settings', exact: true }).count()) === 1)
  await shot(one, '11-sidebar-footer')
  await one.locator('[data-recents]').getByText('Sample chat 60').scrollIntoViewIfNeeded()
  check('long history: scrolling the list keeps Settings in place', await inView(one, footer))
  await footer.click()
  await one.locator('[data-settings-screen="index"]').waitFor()
  check('sidebar Settings closes the drawer and opens the index', await one.locator('[data-recents]').waitFor({ state: 'hidden', timeout: 3000 }).then(() => true, () => false))
  await closeSettings(one)

  // --- 7. The chat keeps streaming, its draft and temporary state while Settings is open -----------
  await one.getByRole('button', { name: 'Choose model' }).click()
  await one.getByRole('option', { name: /^demo-claude/ }).click()
  await one.locator('header').getByRole('button', { name: 'New chat', exact: true }).click()
  const chatId = await one.locator('[data-chat-id]').getAttribute('data-chat-id')
  replies.hold()
  await prompt(one).fill('What tabs do I have open?')
  await prompt(one).press('Enter')
  await until('reply held', async () => replies.waiting() > 0)
  await openSettings(one, 'mcp')
  replies.release()
  await until('reply finished behind Settings', async () => (await one.locator('[data-chat-status]').getAttribute('data-chat-status')) === 'ready')
  await closeSettings(one)
  check('streaming: the reply finished while Settings was open, in the same chat', (await one.locator('article').count()) === 2 && (await one.locator('[data-chat-id]').getAttribute('data-chat-id')) === chatId)
  await prompt(one).fill('half-typed follow-up')
  await openSettings(one, 'providers')
  await closeSettings(one)
  check('draft: the typed text survives a trip through Settings', (await prompt(one).inputValue()) === 'half-typed follow-up')
  await one.getByRole('button', { name: 'Temporary chat' }).click()
  await prompt(one).fill('temporary question')
  await openSettings(one)
  await closeSettings(one)
  check('temporary chat: still temporary with its text after Settings', (await one.getByRole('button', { name: 'Leave temporary chat' }).getAttribute('aria-pressed')) === 'true' && (await prompt(one).inputValue()) === 'temporary question')
  await one.getByRole('button', { name: 'Leave temporary chat' }).click()
  await prompt(one).fill('')

  // --- 8. Two panels: changes show in both, a removed entry closes the other editor ----------------
  const two = await openPanel()
  await openSettings(two, 'mcp')
  await two.getByRole('button', { name: 'Edit notes' }).click()
  await openSettings(one, 'mcp')
  await one.getByRole('button', { name: 'Edit notes' }).click()
  await one.getByRole('button', { name: 'Remove server' }).click()
  const confirm = one.getByRole('dialog', { name: 'Remove “notes”?' })
  check('remove: confirmation names the entry', await confirm.isVisible())
  await shot(one, '12-remove-confirm')
  await one.locator('[data-confirm-remove]').click()
  await one.locator('[data-settings-screen="mcp"]').waitFor()
  await two.locator('[data-settings-screen="mcp"]').waitFor({ timeout: 5000 }).catch(() => {})
  check('two panels: removing a server closes its editor in the other panel', (await screenOf(two)) === 'mcp' && !(await two.getByRole('button', { name: 'Edit notes' }).count()))
  await settingsSection(two, 'permissions')
  await one.getByRole('button', { name: 'Back' }).click()
  await closeSettings(one)
  await one.getByRole('button', { name: 'Permission mode' }).click()
  await one.getByRole('menuitemcheckbox', { name: /Full access/ }).click()
  await one.keyboard.press('Escape')
  await until('other panel shows Full access', async () => (await two.getByRole('radio', { name: /Full access/ }).getAttribute('aria-checked')) === 'true', 5000).catch(() => {})
  check('two panels: a mode change shows in the other panel\'s Settings', (await two.getByRole('radio', { name: /Full access/ }).getAttribute('aria-checked')) === 'true')
  await two.close()

  // --- 9. Narrow and wide panels, light and dark ----------------------------------------------------
  for (const scheme of ['light', 'dark']) {
    await one.emulateMedia({ colorScheme: scheme })
    await until(`${scheme} theme`, async () => (await one.evaluate(() => document.documentElement.classList.contains('dark'))) === (scheme === 'dark'))
    for (const width of [320, 480]) {
      await one.setViewportSize({ width, height: 640 })
      const bad = []
      await openSettings(one)
      for (const section of ['providers', 'mcp', 'permissions', 'instructions']) {
        await settingsSection(one, section)
        if (!(await fits(one))) bad.push(section)
        if (section === 'instructions' && !(await inView(one, one.getByRole('button', { name: 'Save', exact: true })))) bad.push('instructions save')
        if (width === 320 || scheme === 'dark') await shot(one, `20-${scheme}-${width}-${section}`)
      }
      await settingsSection(one, 'providers')
      await one.getByRole('button', { name: /^Edit Example gateway/ }).click()
      if (!(await fits(one))) bad.push('provider editor')
      for (const name of ['Save', 'Cancel', 'Test connection']) if (!(await inView(one, one.getByRole('button', { name, exact: true })))) bad.push(`editor ${name}`)
      await shot(one, `20-${scheme}-${width}-provider-editor`)
      await one.getByRole('button', { name: 'Cancel' }).click()
      await one.getByRole('button', { name: 'Back' }).click()
      if (!(await fits(one))) bad.push('index')
      await shot(one, `20-${scheme}-${width}-index`)
      await closeSettings(one)
      await one.getByRole('button', { name: 'Toggle sidebar' }).click()
      if (!(await inView(one, one.locator('[data-sidebar-settings]')))) bad.push('sidebar footer')
      await shot(one, `20-${scheme}-${width}-sidebar`)
      await one.getByRole('button', { name: 'Close sidebar' }).click()
      await one.locator('[data-recents]').waitFor({ state: 'hidden' })
      check(`${scheme} ${width}px: no sideways scroll and every action in reach`, !bad.length, bad.join(', '))
    }
  }
  await one.emulateMedia({ colorScheme: 'light' })
} catch (e) {
  check('run completed', false, e.stack ?? e)
} finally {
  await ctx.close()
  rmSync(profile, { recursive: true, force: true })
  mock.server.close?.(); mcp.server.close?.()
}
const failed = results.filter(r => !r.ok).length
console.log(`\n${results.length - failed}/${results.length} passed`)
process.exit(failed ? 1 : 0)
