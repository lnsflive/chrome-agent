// The vault in the real extension: Settings (list, add, edit, replace, remove), typing entries on two
// different sites in all three permission modes, the field and page checks, and that a secret never
// reaches the model, the screen, a tool result, a saved chat, a draft, a title or an export.
// Run after `pnpm build`: node tests/e2e-vault.mjs. Screenshots go to .probe/vault/.
//
// The secret is a fresh synthetic marker per run. It is never printed: failures report only which
// place held it.
import { chromium } from 'playwright-core'
import { replies, requests, startMockProvider } from './mock-provider.mjs'
import { closeSettings, openSettings, settingsSection } from './settings-nav.mjs'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'

const dist = resolve(import.meta.dirname, '../dist')
const out = resolve(import.meta.dirname, '../.probe/vault')
mkdirSync(out, { recursive: true })
const exe = process.env.CA_CHROME ?? `${process.env.HOME}/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome`
const MARKER = `syn-${randomBytes(6).toString('hex')}`
const ENV_URL = 'https://env.example.test'

// Two sites on different origins (two ports). The login page echoes nothing; the second site echoes
// what is typed into its plain API key field back into the page, the title and the address, the
// way a careless site might.
const login = `<title>Sample login</title><main><h1>Sign in</h1>
  <form id="f" onsubmit="event.preventDefault(); document.getElementById('state').textContent = 'Signed in as ' + user.value">
    <label>Username <input id="user" name="username" autocomplete="username"></label>
    <label>Password <input id="pw" type="password" name="password" autocomplete="current-password"></label>
    <button type="button" id="reveal" onclick="pw.type = pw.type === 'password' ? 'text' : 'password'">Show password</button>
    <button type="submit">Sign in</button>
  </form><p id="state">Signed out</p>
  <label>Card number <input id="card" autocomplete="cc-number"></label>
  <label>One-time code <input id="otp" type="password" autocomplete="one-time-code"></label>
  <select id="plan" aria-label="Plan"><option>Free</option><option>Team</option></select>
  <div id="notes" contenteditable="true" role="textbox" aria-label="Notes"></div></main>`
const keys = `<title>API settings</title><main><h1>API settings</h1>
  <label>API key <input id="key" name="api_key"></label>
  <label>Endpoint <input id="endpoint" name="endpoint"></label>
  <p>Echo: <span id="echo"></span></p></main><script>
  key.addEventListener('input', () => { echo.textContent = key.value; document.title = 'API settings ' + key.value; history.replaceState(null, '', '?k=' + encodeURIComponent(key.value)) })
  </script>`
const serve = html => new Promise(r => { const s = createServer((q, res) => { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(html) }); s.listen(0, '127.0.0.1', () => r(s)) })
const siteA = await serve(login), siteB = await serve(keys)
const originA = `http://127.0.0.1:${siteA.address().port}`, originB = `http://127.0.0.1:${siteB.address().port}`

const mock = await startMockProvider()
const profile = mkdtempSync(join(tmpdir(), 'ca-vault-'))
const downloads = mkdtempSync(join(tmpdir(), 'ca-vault-dl-'))
const ctx = await chromium.launchPersistentContext(profile, {
  executablePath: exe, headless: true, acceptDownloads: true, downloadsPath: downloads,
  args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`, '--headless=new']
})

const results = []
const check = (name, ok, detail = '') => {
  const safe = String(detail).split(MARKER).join('[marker]').replace(/\s+/g, ' ').slice(0, 240)
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${safe && !ok ? ' — ' + safe : ''}`)
}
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

let sw, extId, panel
const prompt = () => panel.getByPlaceholder(/Ask about/)
const card = () => panel.locator('[data-input-confirm]')
async function ask(text) {
  const before = await panel.locator('article').count()
  await prompt().fill(text)
  await prompt().press('Enter')
  await panel.waitForFunction(n => document.querySelectorAll('article').length > n, before)
  return before
}
async function reply(before) {
  await until('reply', async () => {
    const s = await panel.locator('[data-chat-status]').getAttribute('data-chat-status')
    return (s === 'ready' || s === 'error') && (await panel.locator('article').count()) > before + 1
  }, 60000)
  return panel.locator('article').last().innerText()
}
const setMode = async label => {
  await panel.getByRole('button', { name: 'Permission mode' }).click()
  await panel.getByRole('menuitemcheckbox', { name: new RegExp(label) }).click()
  await panel.keyboard.press('Escape')
}
// Storage by entry id: which area holds the metadata and which the value.
const placement = name => sw.evaluate(async n => {
  const l = await chrome.storage.local.get(null), s = await chrome.storage.session.get(null)
  const meta = [...Object.values(l), ...Object.values(s)].find(v => v?.name === n && v?.id)
  if (!meta) return null
  const id = meta.id
  // Complete records (metadata and value of one revision) of this entry in an area.
  const recs = o => Object.keys(o).filter(k => k.startsWith(`vault:${id}:`) && k.replace(/^vault:/, 'vaultval:') in o).length
  const loose = o => Object.keys(o).filter(k => k.startsWith(`vault:${id}`) || k.startsWith(`vaultval:${id}`)).length
  return { id, local: { meta: recs(l) === 1, value: loose(l) === 2, keys: loose(l) }, session: { meta: recs(s) === 1, value: loose(s) === 2, keys: loose(s) } }
}, name)
const has = (p, area) => p[area].meta && p[area].value
const none = (p, area) => p[area].keys === 0
// Make the panel's next removal of vault keys in one storage area fail, as a cleanup can.
const failNextRemove = which => panel.evaluate(w => {
  const a = chrome.storage[w], orig = a.remove.bind(a)
  let left = 1
  a.remove = keys => ([keys].flat().some(k => /^vault/.test(k)) && left-- > 0) ? Promise.reject(new Error('synthetic cleanup failure')) : orig(keys)
}, which)
const rowText = name => panel.locator('[data-settings-row^="vault:"]').filter({ hasText: name }).innerText()
async function setRemember(name, on) {
  await panel.getByRole('button', { name: `Edit ${name}` }).click()
  const sw_ = panel.getByRole('switch', { name: 'Remember on this device' })
  if (((await sw_.getAttribute('aria-checked')) === 'true') !== on) await sw_.click()
  await panel.getByRole('button', { name: 'Save', exact: true }).click()
  await panel.locator('[data-settings-screen="vault"]').waitFor()
  await until(`${name} saved`, async () => new RegExp(on ? 'Remembered' : 'Session').test(await rowText(name)), 5000).catch(() => {})
}

// Every place a secret must never be: storage (both areas), the panel's screen text and the
// provider's requests. Returns the names of the places that held it.
async function leaks() {
  const where = []
  const stored = await sw.evaluate(async m => {
    const l = await chrome.storage.local.get(null), s = await chrome.storage.session.get(null)
    const holds = (o) => Object.entries(o).filter(([k, v]) => !/^(vaultval:|vaultretired)/.test(k) && JSON.stringify(v).includes(m)).map(([k]) => k.replace(/:.*/, ':…'))
    return [...holds(l), ...holds(s)]
  }, MARKER)
  if (stored.length) where.push(`storage (${[...new Set(stored)].join(', ')})`)
  if ((await panel.locator('body').innerText()).includes(MARKER)) where.push('panel text')
  if (await panel.evaluate(m => [...document.querySelectorAll('input, textarea')].some(e => e.value.includes(m)), MARKER)) where.push('panel fields')
  if (requests.contain(MARKER)) where.push('provider requests')
  return where
}

try {
  sw = ctx.serviceWorkers()[0] ?? await ctx.waitForEvent('serviceworker')
  extId = new URL(sw.url()).host
  const pageA = await ctx.newPage(); await pageA.goto(`${originA}/login`)
  const pageB = await ctx.newPage(); await pageB.goto(`${originB}/keys`)
  panel = await ctx.newPage()
  await panel.setViewportSize({ width: 420, height: 760 })
  await panel.goto(`chrome-extension://${extId}/sidepanel.html`)
  await panel.getByRole('button', { name: 'Add provider' }).click()
  await panel.getByRole('menuitem', { name: 'Custom / gateway' }).click()
  await panel.getByPlaceholder('My gateway').fill('Test gateway')
  await panel.getByPlaceholder('https://api.openai.com/v1').fill(mock.url)
  await panel.getByPlaceholder('sk-…').fill('mock-key-not-secret')
  await panel.getByRole('button', { name: 'Save', exact: true }).click()
  await panel.locator('[data-settings-screen="providers"]').waitFor()

  // --- 1. Settings: empty state, add Env and Secret, list, edit, replace, remove -------------------
  await settingsSection(panel, 'vault')
  check('vault: the empty state explains Env and Secret with examples', /No vault entries yet/.test(await panel.locator('[data-settings-empty]').innerText()) && /\{\{env:BASE_URL\}\}/.test(await panel.locator('[data-settings-empty]').innerText()) && /\{\{vault:LOGIN_PASSWORD\}\}/.test(await panel.locator('[data-settings-empty]').innerText()))
  check('vault: the global-use notice is shown', /Available on any site\. Sites can read values filled into a field\./.test(await panel.locator('[data-vault-notice]').innerText()))
  await shot(panel, '01-vault-empty')

  await panel.getByRole('button', { name: 'Add vault entry' }).click()
  check('add: a new entry defaults to Secret, session only', (await panel.getByRole('radio', { name: /Secret/ }).getAttribute('aria-checked')) === 'true' && (await panel.getByRole('switch', { name: 'Remember on this device' }).getAttribute('aria-checked')) === 'false' && /Only available this session/.test(await panel.locator('[data-settings]').innerText()))
  await panel.getByPlaceholder('LOGIN_PASSWORD').fill('LOGIN_PASSWORD')
  const secretBox = panel.locator('[data-vault-secret-input] input, input[data-vault-secret-input]').first()
  check('add: a secret is typed into a masked field with no reveal', (await secretBox.getAttribute('type')) === 'password' && !(await panel.getByRole('button', { name: /Show|Reveal/ }).count()))
  await secretBox.fill(MARKER)
  check('add: the preview shows the placeholder token', (await panel.locator('[data-vault-preview]').innerText()) === '{{vault:LOGIN_PASSWORD}}')
  await shot(panel, '02-vault-add-secret')
  await panel.getByRole('button', { name: 'Save', exact: true }).click()
  await panel.locator('[data-settings-screen="vault"]').waitFor()
  const stored = await sw.evaluate(async m => ({ local: JSON.stringify(await chrome.storage.local.get(null)).includes(m), session: Object.entries(await chrome.storage.session.get(null)).filter(([k]) => k.startsWith('vaultval:')).length }), MARKER)
  check('add: a session secret is in session storage only', !stored.local && stored.session === 1, JSON.stringify(stored))

  await panel.getByRole('button', { name: 'Add vault entry' }).click()
  await panel.getByPlaceholder('LOGIN_PASSWORD').fill('LOGIN_USER')
  await panel.getByRole('radio', { name: /Env/ }).click()
  await panel.getByPlaceholder('https://example.test').fill('sample.user')
  check('add Env: warns that Env values can appear in chats and exports', /Env values can appear in chats and exports/.test(await panel.locator('[data-settings]').innerText()))
  await panel.getByRole('switch', { name: 'Remember on this device' }).click()
  check('add Env: Remember without a passphrase says it is unencrypted', /Saved unencrypted in this Chrome profile/.test(await panel.locator('[data-settings]').innerText()))
  await shot(panel, '03-vault-add-env')
  await panel.getByRole('button', { name: 'Save', exact: true }).click()
  await panel.locator('[data-settings-screen="vault"]').waitFor()
  await panel.getByRole('button', { name: 'Add vault entry' }).click()
  await panel.getByPlaceholder('LOGIN_PASSWORD').fill('API_ENDPOINT')
  await panel.getByRole('radio', { name: /Env/ }).click()
  await panel.getByPlaceholder('https://example.test').fill(ENV_URL)
  await panel.getByRole('button', { name: 'Save', exact: true }).click()
  await panel.locator('[data-settings-screen="vault"]').waitFor()
  // Duplicate and bad names are refused in the editor.
  await panel.getByRole('button', { name: 'Add vault entry' }).click()
  await panel.getByPlaceholder('LOGIN_PASSWORD').fill('LOGIN_PASSWORD')
  await panel.locator('input[data-vault-secret-input]').fill('another-value')
  await panel.getByRole('button', { name: 'Save', exact: true }).click()
  check('add: a duplicate name is refused with an alert', /already an entry named LOGIN_PASSWORD/.test(await panel.locator('[data-editor-error]').innerText()))
  await panel.getByRole('button', { name: 'Cancel' }).click()

  const list = await panel.locator('[data-settings-row^="vault:"]').allInnerTexts()
  check('list: names with kind and where each is kept', list.length === 3 && list.some(t => /LOGIN_PASSWORD/.test(t) && /Secret · Session/.test(t)) && list.some(t => /LOGIN_USER/.test(t) && /Env · Remembered/.test(t)), JSON.stringify(list))
  check('list: an Env row shows its value, readable', (await rowText('API_ENDPOINT')).includes(ENV_URL))
  check('list: no secret value anywhere on the screen', !(await panel.locator('body').innerText()).includes(MARKER))
  await shot(panel, '04-vault-list')
  await panel.getByRole('button', { name: 'Actions for LOGIN_PASSWORD' }).click()
  await panel.getByRole('menuitem', { name: 'Copy placeholder' }).waitFor()
  await shot(panel, '05-vault-row-menu')
  await panel.keyboard.press('Escape')

  // Edit an existing secret: fixed mask and Replace, never its value.
  await panel.getByRole('button', { name: 'Edit LOGIN_PASSWORD' }).click()
  const editorText = await panel.locator('[data-settings]').innerText()
  const loaded = await panel.evaluate(m => [...document.querySelectorAll('input, textarea')].some(e => e.value.includes(m)), MARKER)
  check('edit secret: a fixed mask and Replace, the value never loaded into the form', await panel.locator('[data-vault-mask]').isVisible() && await panel.getByRole('button', { name: 'Replace' }).isVisible() && !loaded && !editorText.includes(MARKER))
  await shot(panel, '06-vault-edit-secret')
  await panel.getByRole('button', { name: 'Cancel' }).click()
  // Moves between session and remembered, checked by entry id: metadata and value land together in
  // the target area, the other area is cleared, and the other entries stay where they are.
  const others = async () => {
    const env = await placement('API_ENDPOINT'), user = await placement('LOGIN_USER')
    return has(env, 'session') && none(env, 'local') && has(user, 'local') && none(user, 'session')
  }
  await setRemember('LOGIN_PASSWORD', true)
  let p = await placement('LOGIN_PASSWORD')
  check('move session → remembered: metadata and value by id in local, none in session', has(p, 'local') && none(p, 'session'), JSON.stringify(p))
  check('move session → remembered: the other entries stay where they were (API_ENDPOINT session, LOGIN_USER local)', await others())
  await setRemember('LOGIN_PASSWORD', false)
  p = await placement('LOGIN_PASSWORD')
  check('move remembered → session: metadata and value by id in session, none in local', has(p, 'session') && none(p, 'local'), JSON.stringify(p))
  check('move remembered → session: the other entries stay where they were', await others())
  // A failed cleanup of the old copy: the move still counts, the list shows the moved copy, and the
  // next save clears the stale one.
  await failNextRemove('session')
  await setRemember('LOGIN_PASSWORD', true)
  p = await placement('LOGIN_PASSWORD')
  check('move session → remembered with a failed cleanup: the remembered copy is listed, a stale session copy is left', has(p, 'local') && has(p, 'session') && /Remembered/.test(await rowText('LOGIN_PASSWORD')) && (await panel.locator('[data-settings-row^="vault:"]').count()) === 3, JSON.stringify(p))
  await setRemember('LOGIN_PASSWORD', true)
  p = await placement('LOGIN_PASSWORD')
  check('the next save clears the stale session copy: one copy, remembered', has(p, 'local') && none(p, 'session') && await others(), JSON.stringify(p))
  // Remembered → session with a failed local cleanup is refused: the editor says so, the entry stays
  // remembered, and after a restart (session storage cleared, panel reloaded) it is the same entry.
  await failNextRemove('local')
  await panel.getByRole('button', { name: 'Edit LOGIN_PASSWORD' }).click()
  await panel.getByRole('switch', { name: 'Remember on this device' }).click()
  await panel.getByRole('button', { name: 'Save', exact: true }).click()
  const refusedMove = await until('move error', async () => /still remembered/.test(await panel.locator('[data-editor-error]').innerText()), 5000).then(() => true, () => false)
  await shot(panel, '14-vault-move-refused')
  check('move refused: the banner offers no Retry, since only the editor\'s Save can retry it', (await panel.locator('[data-save-failures]').count()) === 0 || !(await panel.locator('[data-save-failures]').getByRole('button', { name: 'Retry' }).count()))
  await panel.getByRole('button', { name: 'Cancel' }).click()
  await panel.locator('[data-settings-screen="vault"]').waitFor()
  p = await placement('LOGIN_PASSWORD')
  check('remembered → session with a failed cleanup: refused with an explanation, still one remembered copy and no session copy', refusedMove && has(p, 'local') && none(p, 'session') && /Remembered/.test(await rowText('LOGIN_PASSWORD')), JSON.stringify(p))
  const sessionBefore = await sw.evaluate(async () => { const all = await chrome.storage.session.get(null); await chrome.storage.session.clear(); return all })
  await panel.reload()
  await openSettings(panel, 'vault')
  check('after a restart: the entry is the remembered one it was reported as', /Remembered/.test(await rowText('LOGIN_PASSWORD')) && (await panel.locator('[data-settings-row^="vault:"]').count()) === 2)
  await sw.evaluate(async all => chrome.storage.session.set(all), sessionBefore)
  await panel.reload()
  await openSettings(panel, 'vault')
  await until('session entries back', async () => (await panel.locator('[data-settings-row^="vault:"]').count()) === 3, 5000)
  // Retried with cleanup working: session only, and nothing remembered is left to come back.
  await setRemember('LOGIN_PASSWORD', false)
  p = await placement('LOGIN_PASSWORD')
  check('remembered → session retried: session copy only, nothing left in local', has(p, 'session') && none(p, 'local'), JSON.stringify(p))
  await setRemember('LOGIN_PASSWORD', true)
  p = await placement('LOGIN_PASSWORD')
  check('back to remembered: one copy', has(p, 'local') && none(p, 'session') && await others(), JSON.stringify(p))
  await panel.getByRole('button', { name: 'Edit LOGIN_PASSWORD' }).click()
  await panel.getByPlaceholder('LOGIN_PASSWORD').fill('SIGNIN_PASSWORD')
  check('edit: renaming warns that old placeholders stop working', /Placeholders that use LOGIN_PASSWORD stop working/.test(await panel.locator('[data-vault-rename]').innerText()))
  await panel.getByPlaceholder('LOGIN_PASSWORD').fill('LOGIN_PASSWORD')
  await panel.getByRole('button', { name: 'Replace' }).click()
  await shot(panel, '07-vault-replace-secret')
  await panel.getByRole('button', { name: 'Save', exact: true }).click()
  check('replace: a new value is required', /Enter a value/.test(await panel.locator('[data-editor-error]').innerText()))
  await panel.locator('input[data-vault-secret-input]').fill(MARKER)
  await panel.getByRole('button', { name: 'Save', exact: true }).click()
  await panel.locator('[data-settings-screen="vault"]').waitFor()
  check('focus returns to the saved entry row', await until('focus', async () => (await panel.evaluate(() => document.activeElement?.dataset.settingsRow ?? '')).startsWith('vault:'), 3000).then(() => true, () => false))

  // Edit an Env entry: its value is shown and editable.
  await panel.getByRole('button', { name: 'Edit API_ENDPOINT' }).click()
  await until('env value loaded', async () => (await panel.getByPlaceholder('https://example.test').inputValue()) === ENV_URL)
  check('edit Env: the value is shown for editing', true)
  await panel.getByRole('button', { name: 'Cancel' }).click()

  // Remove asks by name.
  await panel.getByRole('button', { name: 'Add vault entry' }).click()
  await panel.getByPlaceholder('LOGIN_PASSWORD').fill('OLD_TOKEN')
  await panel.locator('input[data-vault-secret-input]').fill('old-token-value')
  await panel.getByRole('button', { name: 'Save', exact: true }).click()
  await panel.locator('[data-settings-screen="vault"]').waitFor()
  await panel.getByRole('button', { name: 'Actions for OLD_TOKEN' }).click()
  await panel.getByRole('menuitem', { name: 'Remove' }).click()
  const confirmRemove = panel.getByRole('dialog', { name: 'Remove OLD_TOKEN?' })
  check('remove: confirmation names the entry and says placeholders stop working', await confirmRemove.isVisible() && /Placeholders that use it stop working/.test(await confirmRemove.innerText()))
  await shot(panel, '08-vault-remove')
  await panel.locator('[data-confirm-remove]').click()
  await panel.getByRole('button', { name: 'Edit OLD_TOKEN' }).waitFor({ state: 'detached' })
  check('remove: the entry is gone from storage', !(await sw.evaluate(async () => Object.values(await chrome.storage.local.get(null)).some(v => v?.name === 'OLD_TOKEN'))))
  await panel.getByRole('button', { name: 'Back' }).click()
  check('index: Vault shows its entry count', /3 entries/.test(await panel.locator('[data-settings-row="vault"]').innerText()))
  await shot(panel, '09-settings-index-with-vault')
  await closeSettings(panel)
  await panel.getByRole('button', { name: 'Choose model' }).click()
  await panel.getByRole('option', { name: /^demo-claude/ }).click()

  // --- 2. The model sees names and kinds only -----------------------------------------------------
  await pageA.bringToFront()
  let n = await ask('What is in my vault?')
  let text = await reply(n)
  // The structured tool result, as the provider received it: names, kinds and placeholders only.
  const listed = requests.toolResults('vault_keys').map(c => { try { return JSON.parse(typeof c === 'string' ? c : JSON.stringify(c)) } catch { return null } }).at(-1)
  const want = [['LOGIN_PASSWORD', 'Secret', '{{vault:LOGIN_PASSWORD}}'], ['LOGIN_USER', 'Env', '{{env:LOGIN_USER}}'], ['API_ENDPOINT', 'Env', '{{env:API_ENDPOINT}}']]
  check('vault_keys result at the provider: every entry with its name, kind and placeholder', !!listed && listed.entries?.length === 3 && want.every(([nm, k, ph]) => listed.entries.some(e => e.name === nm && e.kind === k && e.placeholder === ph)), JSON.stringify(listed))
  check('vault_keys result at the provider: no values, of either kind', !!listed && listed.entries.every(e => Object.keys(e).sort().join() === 'kind,name,placeholder') && !JSON.stringify(listed).includes(ENV_URL) && !requests.contain(MARKER))
  const storedResult = await sw.evaluate(async () => {
    const all = await chrome.storage.local.get(null)
    const parts = Object.entries(all).filter(([k]) => k.startsWith('chat:')).flatMap(([, v]) => (v?.messages ?? []).flatMap(m => m.parts ?? []))
    return parts.filter(p => p.type === 'tool-vault_keys').map(p => p.output).at(-1) ?? null
  })
  check('vault_keys result in the saved chat: the same three names, no values', storedResult?.entries?.length === 3 && !JSON.stringify(storedResult).includes(ENV_URL) && !JSON.stringify(storedResult).includes(MARKER), JSON.stringify(storedResult)?.slice(0, 200))
  // Rendering, separately: the reply lists each placeholder and Markdown leaves the braces alone.
  check('vault_keys reply renders each placeholder intact', want.every(([nm, k, ph]) => text.includes(`${nm} (${k}): ${ph}`)), text)

  // --- 3. Manual: the ordinary card, the placeholder shown, Run fills the password ----------------
  await setMode('Manual')
  n = await ask('Type "{{vault:LOGIN_PASSWORD}}" into the password')
  await card().waitFor({ timeout: 30000 })
  await until('card checked', async () => !/element…/.test(await card().innerText()))
  const cardText = await card().innerText()
  check('Manual: the card shows the placeholder, the field and the page, never the value', /\{\{vault:LOGIN_PASSWORD\}\}/.test(cardText) && /“Password”/.test(cardText) && /Sample login/.test(cardText) && !cardText.includes(MARKER), cardText)
  check('Manual: the card says it fills from the vault and that the site can read it', /Fills in LOGIN_PASSWORD from your vault/.test(cardText) && /This site can read/.test(cardText))
  check('Manual: the card labels the text as Placeholder', /^Placeholder/.test(await card().locator('[data-input-label]').innerText()))
  check('Manual: Run is enabled for a vault secret in a password field', await card().getByRole('button', { name: 'Run' }).isEnabled())
  check('Manual: no vault-specific extra step (one card, no Always allow)', (await panel.locator('[data-input-confirm]').count()) === 1 && !(await card().getByRole('button', { name: /Always allow/ }).count()))
  await shot(panel, '10-card-vault-password')
  await card().getByRole('button', { name: 'Run' }).click()
  text = await reply(n)
  check('Manual: the secret is in the password field', (await pageA.locator('#pw').inputValue()) === MARKER && /Done/.test(text))

  // Decline does nothing.
  await pageA.locator('#pw').fill('')
  n = await ask('Type "{{vault:LOGIN_PASSWORD}}" into the password')
  await card().waitFor({ timeout: 30000 })
  await card().getByRole('button', { name: 'Decline' }).click()
  text = await reply(n)
  check('Manual: Decline leaves the field empty', (await pageA.locator('#pw').inputValue()) === '' && /Nothing was done/.test(text))

  // Env inside ordinary text, in Manual.
  n = await ask('Type "{{env:LOGIN_USER}}" into the username')
  await card().waitFor({ timeout: 30000 })
  check('Manual: an Env placeholder shows as written on the card, labelled Placeholder', /\{\{env:LOGIN_USER\}\}/.test(await card().innerText()) && /^Placeholder/.test(await card().locator('[data-input-label]').innerText()))
  await card().getByRole('button', { name: 'Run' }).click()
  await reply(n)
  check('Manual: the Env value is typed', (await pageA.locator('#user').inputValue()) === 'sample.user')

  // --- 4. Auto: an ordinary fill runs without a vault pause; submit still asks --------------------
  await setMode('Auto')
  n = await ask('Type "{{vault:LOGIN_PASSWORD}}" into the password')
  text = await reply(n)
  check('Auto: a vault password fill runs without a card', !(await card().count()) && (await pageA.locator('#pw').inputValue()) === MARKER, text)
  n = await ask('Type "{{vault:LOGIN_PASSWORD}}" into the password and send')
  await card().waitFor({ timeout: 30000 })
  check('Auto: submitting still pauses for the usual reason', /presses Enter/.test(await card().locator('[data-paused-reason]').innerText()))
  await card().getByRole('button', { name: 'Run' }).click()
  await reply(n)
  check('Auto: the form submitted after Run', /Signed in as sample\.user/.test(await pageA.locator('#state').innerText()))

  // --- 5. Field checks hold in every mode ----------------------------------------------------------
  const refusals = []
  for (const [ask_, field, why] of [
    ['Type "hunter2" into the password', '#pw', /Only a vault secret/],
    ['Type "{{env:LOGIN_USER}}" into the password', '#pw', /Only a vault secret/],
    ['Type "{{vault:LOGIN_PASSWORD}}" into the card number', '#card', /never allowed/],
    ['Type "{{vault:LOGIN_PASSWORD}}" into the one-time code', '#otp', /never allowed/],
    ['Type "{{vault:LOGIN_PASSWORD}}" into the plan', '#plan', /password field or a plain text field/],
    ['Type "{{vault:LOGIN_PASSWORD}}" into the notes', '#notes', /password field or a plain text field/],
    ['Type "{{vault:MISSING}}" into the username', '#user', /no vault entry named MISSING/],
    ['Type "{{env:LOGIN_PASSWORD}}" into the username', '#user', /is a Secret/],
    ['Type "{{vault:LOGIN_USER}}" into the username', '#user', /is an Env entry/],
    ['Type "pw {{vault:LOGIN_PASSWORD}}" into the username', '#user', /whole text/]
  ]) {
    await pageA.locator('#pw').fill('')
    const before = await pageA.locator(field).evaluate(e => e.value ?? e.innerText)
    for (const mode of ['Manual', 'Auto', 'Full access']) {
      await setMode(mode)
      n = await ask(ask_)
      const shown = await card().waitFor({ timeout: 4000 }).then(() => true, () => false)
      if (shown) {
        await until('card checked', async () => !/element…/.test(await card().innerText()))
        const runOff = await card().getByRole('button', { name: 'Run' }).isDisabled()
        const said = why.test(await card().innerText())
        await card().getByRole('button', { name: 'Decline' }).click()
        const t = await reply(n)
        if (!runOff || !said) refusals.push(`${mode}: ${ask_} (card ${runOff ? 'disabled' : 'enabled'}, ${said ? 'explained' : 'unexplained'}) ${t.slice(0, 80)}`)
      } else {
        const t = await reply(n)
        if (!why.test(t)) refusals.push(`${mode}: ${ask_} → ${t.slice(0, 120)}`)
      }
      const now = await pageA.locator(field).evaluate(e => e.value ?? e.innerText)
      if (now !== before) refusals.push(`${mode}: ${ask_} changed the field`)
    }
  }
  check('in all three modes: literal or Env text in a password field, payment, OTP, select, rich editor, missing, wrong kind and mixed secrets are refused, and fields stay unchanged', !refusals.length, refusals.join(' | '))

  // --- 6. The same secret on a different site; readback, echoes, screenshots ------------------------
  await setMode('Full access')
  await pageB.bringToFront()
  n = await ask('Type "{{vault:LOGIN_PASSWORD}}" into the api key')
  await reply(n)
  check('another site: the same secret fills a plain API key field (no site list)', (await pageB.locator('#key').inputValue()) === MARKER)
  n = await ask('Type "{{env:API_ENDPOINT}}/v2" into the endpoint')
  await reply(n)
  check('another site: Env inside text expands once, after the page put the secret in its address', (await pageB.locator('#endpoint').inputValue()) === `${ENV_URL}/v2` && new URL(pageB.url()).searchParams.get('k') === MARKER)
  n = await ask('Show me what the page says now')
  text = await reply(n)
  check('readback: the page text, title, address and field values are returned without the secret', !text.includes(MARKER) && !text.includes(encodeURIComponent(MARKER)) && /\[secret removed\]/.test(text), text.slice(0, 200))
  check('readback: Env values stay readable', text.includes(ENV_URL))
  check('readback: the address is a reference, not the page\'s real address', /https:\/\/redacted\.invalid\/page\/[0-9a-f-]{36}/.test(text) && !text.includes(originB))
  const imageIn = from => requests.all().slice(from).some(r => /"image_url"|data:image\/|"\/9j\//.test(r))
  let sent = requests.all().length
  n = await ask('Screenshot this page')
  text = await reply(n)
  check('screenshot refused: no image reaches the provider', !imageIn(sent))
  check('screenshot refused: the tool summary says it was not taken', (await panel.locator('article').last().getByText('Screenshot not taken').count()) > 0 && !(await panel.locator('article').last().getByText('Took screenshot').count()))
  check('screenshot: withheld while the page may show a secret, with a safe explanation', /not taken/.test(text) && !text.includes(MARKER), text.slice(0, 160))
  // A revealed password: fill it again first (the refusal checks above cleared it), confirm the
  // field holds the marker, then let the page show it as text.
  await pageA.bringToFront()
  n = await ask('Type "{{vault:LOGIN_PASSWORD}}" into the password')
  await reply(n)
  check('revealed password: the field holds the secret again before the reveal', (await pageA.locator('#pw').inputValue()) === MARKER)
  await pageA.locator('#reveal').click()
  check('revealed password: the page shows it as text', (await pageA.locator('#pw').getAttribute('type')) === 'text')
  n = await ask('Show me what the page says now')
  text = await reply(n)
  const pwEl = /"name":"Password"[^}]*}/.exec(text)?.[0] ?? ''
  check('readback: a password revealed as text by the page is still withheld (listed with no value)', !text.includes(MARKER) && !!pwEl && !/"value"/.test(pwEl), pwEl)
  sent = requests.all().length
  n = await ask('Screenshot this page')
  text = await reply(n)
  check('screenshot: refused for a revealed password, and no image reaches the provider', /not taken/.test(text) && !imageIn(sent))
  await pageA.locator('#reveal').click()
  // Control: a page with no vault value is captured, so the refusals above are not a broken tool.
  const pageC = await ctx.newPage(); await pageC.goto(`${originA}/clean`)
  sent = requests.all().length
  n = await ask('Screenshot this page')
  text = await reply(n)
  check('control: a page with nothing from the vault is captured and its image sent', !/not taken/.test(text) && imageIn(sent), text.slice(0, 120))
  check('control: its summary says Took screenshot', (await panel.locator('article').last().getByText('Took screenshot').count()) > 0)
  await pageC.close()

  // The user pasting the secret into the chat by mistake.
  await pageB.bringToFront()
  await prompt().fill(`my password is ${MARKER}`)
  await panel.waitForTimeout(600)
  const draftHeld = await sw.evaluate(async m => Object.entries(await chrome.storage.local.get(null)).some(([k, v]) => k.startsWith('draft:') && String(v).includes(m)), MARKER)
  check('draft: a secret typed into the prompt is not saved in the draft', !draftHeld)
  await prompt().press('Enter')
  await until('reply', async () => (await panel.locator('[data-chat-status]').getAttribute('data-chat-status')) === 'ready', 60000)

  check('live: a secret typed into the chat is masked in the conversation on screen', !(await panel.locator('body').innerText()).includes(MARKER) && /\[secret removed\]/.test(await panel.locator('article').filter({ hasText: 'my password is' }).last().innerText()))
  // Edit a message to hold the secret, then send.
  const mine = panel.locator('article').filter({ hasText: 'my password is' }).last()
  await mine.hover()
  await mine.getByRole('button', { name: 'Edit message' }).click()
  const editBox = panel.getByRole('textbox', { name: 'Edit message' })
  check('live edit: the edit box opens with the masked text, not the secret', !(await editBox.inputValue()).includes(MARKER))
  await editBox.fill(`edited: my password is ${MARKER}`)
  await editBox.press('Enter')
  await until('reply', async () => (await panel.locator('[data-chat-status]').getAttribute('data-chat-status')) === 'ready', 60000)
  check('live edit: the edited message is masked on screen', !(await panel.locator('body').innerText()).includes(MARKER) && (await panel.locator('article').filter({ hasText: 'edited: my password is [secret removed]' }).count()) > 0)
  // A streaming reply that echoes the secret is masked while it streams, not only at the end.
  replies.say(`The value is ${MARKER} as you asked, and then some more words to keep it streaming for a while longer.`)
  let streamed = false
  n = await panel.locator('article').count()
  await prompt().fill('Say the phrase')
  await prompt().press('Enter')
  const end = Date.now() + 30000
  while (Date.now() < end) {
    const t = await panel.locator('body').innerText()
    if (t.includes(MARKER)) { streamed = true; break }
    if ((await panel.locator('[data-chat-status]').getAttribute('data-chat-status')) === 'ready' && (await panel.locator('article').count()) > n + 1) break
    await panel.waitForTimeout(30)
  }
  const last = await panel.locator('article').last().innerText()
  check('live streaming: a reply echoing the secret never shows it, while streaming or after', !streamed && /\[secret removed\]/.test(last), last.slice(0, 120))
  // --- 7. Exports, saved chats, provider traffic --------------------------------------------------
  for (const fmt of ['Markdown (.md)', 'JSON (.json)']) {
    const dl = panel.waitForEvent('download')
    await panel.getByRole('button', { name: 'Export chat' }).click()
    await panel.getByRole('menuitem', { name: fmt }).click()
    const file = await dl
    const path = join(downloads, file.suggestedFilename())
    await file.saveAs(path)
    check(`export ${fmt}: no secret`, !readFileSync(path, 'utf8').includes(MARKER) && !readFileSync(path, 'utf8').includes(encodeURIComponent(MARKER)))
  }
  // Branch from the edited message: the new chat and its prompt are masked.
  const edited = panel.locator('article').filter({ hasText: 'edited: my password is' }).last()
  await edited.hover()
  await edited.getByRole('button', { name: 'Branch in new chat' }).click()
  await panel.locator('[data-chat-title]').getByText(/^Branch · /).waitFor()
  check('live branch: the branched chat and its prompt hold no secret', !(await panel.locator('body').innerText()).includes(MARKER) && !(await prompt().inputValue()).includes(MARKER) && /\[secret removed\]/.test(await prompt().inputValue()))
  await shot(panel, '12-live-redaction-branch')
  await prompt().fill('')

  // Rendering on its own: bare placeholders and the mark keep their brackets outside code, and code
  // is shown as written.
  replies.say('Use {{vault:LOGIN_PASSWORD}} or {{env:API_ENDPOINT}} here; [secret removed] stays; `{{env:LOGIN_USER}}` in code.')
  n = await ask('Say the phrase')
  text = await reply(n)
  check('rendering: bare placeholders, the mark and code spans show exactly as written', text.includes('Use {{vault:LOGIN_PASSWORD}} or {{env:API_ENDPOINT}} here; [secret removed] stays; {{env:LOGIN_USER}} in code.') && !text.includes('\\'), text)
  const where = await leaks()
  check('no secret in storage outside the vault, on screen, or in any provider request', !where.length, where.join(', '))
  check('provider requests carry the placeholder instead', requests.all().some(r => r.includes('{{vault:LOGIN_PASSWORD}}')))

  // --- 8. Entries changed while a card is open ---------------------------------------------------
  await setMode('Manual')
  await pageA.bringToFront()
  await pageA.locator('#pw').fill('')
  const bump = name => sw.evaluate(async n => {
    for (const a of [chrome.storage.local, chrome.storage.session]) {
      const all = await a.get(null)
      const key = Object.keys(all).find(k => k.startsWith('vault:') && all[k]?.name === n)
      if (key) await a.set({ [key]: { ...all[key], updatedAt: Date.now() + 1000 } })
    }
  }, name)
  // Changed in another window after the card showed: Run is refused before anything is typed.
  n = await ask('Type "{{vault:LOGIN_PASSWORD}}" into the password')
  await card().waitFor({ timeout: 30000 })
  await until('card checked', async () => !/element…/.test(await card().innerText()))
  await bump('LOGIN_PASSWORD')
  await card().getByRole('button', { name: 'Run' }).click()
  text = await reply(n)
  check('changed after the card showed: Run is refused, nothing typed', /changed after the action was approved/.test(text) && (await pageA.locator('#pw').inputValue()) === '' && !text.includes(MARKER), text.slice(0, 160))
  await pageA.locator('#pw').fill('')
  // Removed while the card is open: the card turns Run off and says why, live.
  n = await ask('Type "{{vault:LOGIN_PASSWORD}}" into the password')
  await card().waitFor({ timeout: 30000 })
  await until('card checked', async () => !/element…/.test(await card().innerText()))
  check('before removal: Run is enabled', await card().getByRole('button', { name: 'Run' }).isEnabled())
  await sw.evaluate(async () => {
    for (const a of [chrome.storage.local, chrome.storage.session]) {
      const all = await a.get(null)
      const id = Object.values(all).find(v => v?.name === 'LOGIN_PASSWORD')?.id
      if (id) await a.remove(Object.keys(all).filter(k => k.startsWith(`vault:${id}`) || k.startsWith(`vaultval:${id}`)))
    }
  })
  const offAfterRemoval = await until('Run disabled', async () => await card().getByRole('button', { name: 'Run' }).isDisabled(), 5000).then(() => true, () => false)
  check('removed while the card is open: Run turns off and the card names the missing entry', offAfterRemoval && /no vault entry named LOGIN_PASSWORD/.test(await card().innerText()))
  await shot(panel, '13-card-removed-entry')
  await card().getByRole('button', { name: 'Decline' }).click()
  text = await reply(n)
  check('removed: nothing is typed', (await pageA.locator('#pw').inputValue()) === '')
  n = await ask('Show me what the page says now')
  text = await reply(n)
  check('a removed secret is still scrubbed from what the agent reads', !text.includes(MARKER))
  const final = await leaks()
  check('end: still no secret anywhere it must not be', !final.length, final.join(', '))
} catch (e) {
  check('run completed', false, e.stack ?? e)
} finally {
  await ctx.close()
  rmSync(profile, { recursive: true, force: true })
  for (const f of readdirSync(downloads)) rmSync(join(downloads, f), { force: true })
  rmSync(downloads, { recursive: true, force: true })
  mock.server.close(); siteA.close(); siteB.close()
}
const failed = results.filter(r => !r.ok).length
console.log(`\n${results.length - failed}/${results.length} passed`)
process.exit(failed ? 1 : 0)
