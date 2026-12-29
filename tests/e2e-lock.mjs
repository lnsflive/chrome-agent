// Passphrase protection in the real extension: set, lock, unlock, wrong passphrase, restart, two
// panels, change and remove, with a provider key, an MCP token and a remembered vault secret. It
// checks local storage holds none of them in plaintext while protected, that locked credentials
// block a chat before any request leaves, and that a passphrase is never stored.
// Run after `pnpm build`: node tests/e2e-lock.mjs. Screenshots go to .probe/lock/.
//
// Every value is synthetic and generated per run. Failures name the place, never the value.
import { chromium } from 'playwright-core'
import { requests, startMockMcp, startMockProvider } from './mock-provider.mjs'
import { closeSettings, openSettings, settingsSection } from './settings-nav.mjs'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'

const dist = resolve(import.meta.dirname, '../dist')
const out = resolve(import.meta.dirname, '../.probe/lock')
mkdirSync(out, { recursive: true })
const exe = process.env.CA_CHROME ?? `${process.env.HOME}/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome`
const tag = randomBytes(5).toString('hex')
const KEY = `synkey-${tag}`, SECRET = `synsecret-${tag}`, TOKEN = `syntoken-${tag}`
const PASS = `synpass-${tag}`, PASS2 = `synpass2-${tag}`
const VALUES = { 'provider key': KEY, 'vault secret': SECRET, 'MCP token': TOKEN, passphrase: PASS, 'new passphrase': PASS2 }

const mock = await startMockProvider()
const mcp = await startMockMcp(TOKEN)
const profile = mkdtempSync(join(tmpdir(), 'ca-lock-'))
let ctx = null
const launch = async () => {
  ctx = await chromium.launchPersistentContext(profile, {
    executablePath: exe, headless: true,
    args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`, '--headless=new']
  })
  const sw = ctx.serviceWorkers()[0] ?? await ctx.waitForEvent('serviceworker')
  return { sw, id: new URL(sw.url()).host }
}

const results = []
const safe = d => Object.values(VALUES).reduce((t, v) => t.split(v).join('[value]'), String(d)).replace(/\s+/g, ' ').slice(0, 240)
const check = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${!ok && detail ? ' — ' + safe(detail) : ''}`) }
const until = async (what, fn, timeout = 15000) => {
  const end = Date.now() + timeout
  for (;;) { const v = await fn().catch(() => false); if (v) return v; if (Date.now() > end) throw new Error(`timed out: ${what}`); await new Promise(r => setTimeout(r, 50)) }
}
const shot = (p, name) => p.waitForTimeout(250).then(() => p.screenshot({ path: join(out, `${name}.png`) }))

let sw, extId
// Which of the synthetic values local storage (and, separately, session storage) holds in plaintext.
const plain = (where = 'local') => sw.evaluate(async ([w, vals]) => {
  const t = JSON.stringify(await chrome.storage[w].get(null))
  return Object.entries(vals).filter(([, v]) => t.includes(v)).map(([k]) => k)
}, [where, VALUES])
const state = p => p.locator('[data-passphrase]').getAttribute('data-lock-state')
// The state has changed and the form that changed it has closed.
const settled = async (p, want) => (await state(p)) === want && !(await p.locator('[data-lock-form]').count())
async function openPanel() {
  const p = await ctx.newPage()
  await p.setViewportSize({ width: 420, height: 760 })
  await p.goto(`chrome-extension://${extId}/sidepanel.html`)
  await p.getByPlaceholder(/Ask about/).or(p.locator('[data-settings]')).first().waitFor()
  return p
}
async function passphrase(p) {
  await openSettings(p)
  await settingsSection(p, 'passphrase')
}
async function submit(p, fields, button) {
  for (const [sel, v] of fields) await p.locator(`${sel} input, input${sel}`).first().fill(v)
  await p.locator('[data-lock-form]').getByRole('button', { name: button }).click()
}

try {
  ;({ sw, id: extId } = await launch())
  let a = await openPanel()
  // Setup: a remembered provider key, a remembered MCP token, a remembered vault secret.
  await a.getByRole('button', { name: 'Add provider' }).click()
  await a.getByRole('menuitem', { name: 'Custom / gateway' }).click()
  await a.getByPlaceholder('My gateway').fill('Test gateway')
  await a.getByPlaceholder('https://api.openai.com/v1').fill(mock.url)
  await a.getByPlaceholder('sk-…').fill(KEY)
  await a.getByRole('button', { name: 'Save', exact: true }).click()
  await a.locator('[data-settings-screen="providers"]').waitFor()
  await settingsSection(a, 'mcp')
  await a.getByRole('button', { name: 'Add MCP server' }).click()
  await a.getByPlaceholder('https://example.com/mcp').fill(mcp.url)
  await a.getByPlaceholder('Optional').fill(TOKEN)
  await a.getByRole('button', { name: 'Save', exact: true }).click()
  await a.locator('[data-settings-screen="mcp"]').waitFor({ timeout: 20000 })
  await settingsSection(a, 'vault')
  await a.getByRole('button', { name: 'Add vault entry' }).click()
  await a.getByPlaceholder('LOGIN_PASSWORD').fill('LOGIN_PASSWORD')
  await a.locator('input[data-vault-secret-input]').fill(SECRET)
  await a.getByRole('switch', { name: 'Remember on this device' }).click()
  await a.getByRole('button', { name: 'Save', exact: true }).click()
  await a.locator('[data-settings-screen="vault"]').waitFor()
  check('before: the remembered key, token and secret are plaintext in local storage (the documented default)', JSON.stringify(await plain()) === JSON.stringify(['provider key', 'vault secret', 'MCP token']), JSON.stringify(await plain()))

  // --- Set ---------------------------------------------------------------------------------------
  await a.getByRole('button', { name: 'Back' }).click()
  check('index: Passphrase shows Off', /Off/.test(await a.locator('[data-settings-row="passphrase"]').innerText()))
  await a.locator('[data-settings-row="passphrase"]').click()
  check('off: explains coverage, session lifetime and no recovery', /Off\./.test(await a.locator('[data-lock-status]').innerText()) && /stay readable/.test(await a.locator('[data-passphrase]').innerText()) && /no recovery/.test(await a.locator('[data-passphrase]').innerText()))
  await shot(a, '01-passphrase-off')
  await a.getByRole('button', { name: 'Set passphrase' }).click()
  await submit(a, [['[data-lock-new]', PASS], ['[data-lock-confirm]', PASS + 'x']], 'Set passphrase')
  check('set: a mismatched confirmation is refused', /do not match/.test(await a.locator('[data-editor-error]').innerText()))
  await submit(a, [['[data-lock-new]', 'short'], ['[data-lock-confirm]', 'short']], 'Set passphrase')
  check('set: a short passphrase is refused', /at least 8/.test(await a.locator('[data-editor-error]').innerText()))
  await shot(a, '02-passphrase-set-form')
  await submit(a, [['[data-lock-new]', PASS], ['[data-lock-confirm]', PASS]], 'Set passphrase')
  await until('unlocked', async () => settled(a, 'unlocked'), 30000)
  check('set: on and unlocked, the form closes and its fields are gone', await until('form closed', async () => !(await a.locator('[data-lock-form]').count()), 10000).then(() => true, () => false))
  check('set: nothing secret is plaintext in local storage, and the passphrase is stored nowhere', (await plain()).length === 0 && !(await plain('session')).includes('passphrase'), `${await plain()} / ${await plain('session')}`)
  await shot(a, '03-passphrase-on')
  await settingsSection(a, 'vault')
  check('vault: the remembered secret shows Encrypted', /Encrypted/.test(await a.locator('[data-settings-row^="vault:"]').first().innerText()))
  await a.getByRole('button', { name: 'Edit LOGIN_PASSWORD' }).click()
  check('vault editor: Remember says it is saved encrypted', /Saved encrypted with your passphrase/.test(await a.locator('[data-settings]').innerText()))
  await a.getByRole('button', { name: 'Cancel' }).click()
  await closeSettings(a)

  // Unlocked: a chat uses the key; the vault types the secret.
  await a.getByRole('button', { name: 'Choose model' }).click()
  await a.getByRole('option', { name: /^demo-claude/ }).click()
  const askChat = async (p, text) => {
    const before = await p.locator('article').count()
    await p.getByPlaceholder(/Ask about/).fill(text)
    await p.getByPlaceholder(/Ask about/).press('Enter')
    await until('reply', async () => (await p.locator('[data-chat-status]').getAttribute('data-chat-status')) !== 'streaming' && (await p.locator('article').count()) > before, 30000)
    await p.waitForTimeout(500)
    return p.locator('article').last().innerText()
  }
  requests.clear()
  await askChat(a, 'What is in my vault?')
  check('unlocked: a chat is sent with the provider key, opened from its sealed record', requests.sentKey(KEY))

  // --- Lock, then a second panel and a restart ----------------------------------------------------
  await passphrase(a)
  await a.getByRole('button', { name: 'Lock now' }).click()
  await until('locked', async () => settled(a, 'locked'))
  const b = await openPanel()
  await passphrase(b)
  check('a second panel sees it locked', (await state(b)) === 'locked')
  await shot(b, '04-passphrase-locked')
  await settingsSection(b, 'providers')
  check('locked: the provider row says Locked, not No key', /Locked/.test(await b.locator('[data-settings-row^="provider:"]').first().innerText()))
  await settingsSection(b, 'mcp')
  check('locked: the MCP row says Locked', /Locked/.test(await b.locator('[data-settings-row^="mcp:"]').first().innerText()))
  await settingsSection(b, 'vault')
  check('locked: the vault secret says Encrypted · Locked', /Encrypted · Locked/.test(await b.locator('[data-settings-row^="vault:"]').first().innerText()))
  await settingsSection(b, 'providers')
  await b.locator('[data-settings-row^="provider:"]').first().click()
  check('locked: the provider editor explains the key is protected', /protected by your passphrase/.test(await b.locator('[data-editor-error]').innerText()))
  requests.clear()
  check('locked: Test connection and Save are off, so no request goes out without the key', await b.getByRole('button', { name: 'Test connection' }).isDisabled() && await b.getByRole('button', { name: 'Save', exact: true }).isDisabled() && requests.all().length === 0)
  check('locked editor: an Unlock form is right there', await b.locator('[data-unlock-inline]').isVisible())
  await shot(b, '05-provider-locked')
  await b.getByRole('button', { name: 'Cancel' }).click()
  await closeSettings(b)
  requests.clear()
  const lockedReply = await askChat(b, 'What is in my vault?')
  check('locked: a chat is refused before any request leaves, and says why', requests.all().length === 0 && /protected by your passphrase/.test(await b.locator('body').innerText()), lockedReply)
  check('locked chat: the error offers Unlock in place', await b.locator('[data-unlock-inline]').isVisible())
  await shot(b, '06-chat-locked')
  // A wrong passphrase there says so; the right one unlocks without sending anything.
  await b.locator('[data-unlock-inline] input').fill('wrong-passphrase')
  await b.locator('[data-unlock-inline]').getByRole('button', { name: 'Unlock' }).click()
  check('locked chat: a wrong passphrase is refused inline', await until('inline error', async () => /not right/.test(await b.locator('[data-unlock-inline]').innerText()), 30000).then(() => true, () => false))
  await b.getByPlaceholder(/Ask about/).fill('typed while locked')
  const articles = await b.locator('article').count()
  requests.clear()
  await b.locator('[data-unlock-inline] input').fill(PASS)
  await b.locator('[data-unlock-inline]').getByRole('button', { name: 'Unlock' }).click()
  const unlockedInline = await until('error gone', async () => !(await b.locator('[data-unlock-inline]').count()), 30000).then(() => true, () => false)
  await b.waitForTimeout(800)
  check('locked chat: unlocking in place clears the error, sends nothing, keeps what was typed and the chat as it was', unlockedInline && requests.all().length === 0 && (await b.getByPlaceholder(/Ask about/).inputValue()) === 'typed while locked' && (await b.locator('article').count()) === articles)
  await passphrase(b)
  await b.getByRole('button', { name: 'Lock now' }).click()
  await until('locked again', async () => settled(b, 'locked'))
  // A vault fill while locked cannot start from a chat: the provider key is locked too, so no request
  // is sent (above). The fill refusal itself is covered in tests/protect.test.ts.
  await b.close()

  // Restart: the browser closes; local storage stays, session storage does not.
  await ctx.close()
  ;({ sw, id: extId } = await launch())
  a = await openPanel()
  await passphrase(a)
  check('after a restart: locked', (await state(a)) === 'locked')
  check('after a restart: still nothing secret in plaintext', (await plain()).length === 0, String(await plain()))
  await a.getByRole('button', { name: 'Unlock' }).click()
  await submit(a, [['[data-lock-current]', 'wrong-passphrase']], 'Unlock')
  check('wrong passphrase: an inline error, still locked, field cleared', /not right/.test(await a.locator('[data-editor-error]').innerText()) && (await state(a)) === 'locked' && (await a.locator('[data-lock-current] input, input[data-lock-current]').first().inputValue()) === '')
  await shot(a, '07-passphrase-wrong')
  await submit(a, [['[data-lock-current]', PASS]], 'Unlock')
  await until('unlocked', async () => settled(a, 'unlocked'), 30000)
  const c = await openPanel()
  await passphrase(c)
  check('unlocking in one panel unlocks the others', await until('c unlocked', async () => (await state(c)) === 'unlocked', 5000).then(() => true, () => false))
  await settingsSection(c, 'providers')
  check('unlocked: the key is usable again (no Locked or No key badge)', !/Locked|No key/.test(await c.locator('[data-settings-row^="provider:"]').first().innerText()))
  await c.close()

  // --- Locking while editors are open in other panels ---------------------------------------------
  const pe = await openPanel(), me = await openPanel()
  await openSettings(pe, 'providers'); await pe.locator('[data-settings-row^="provider:"]').first().click()
  await pe.getByLabel('Name').or(pe.getByPlaceholder('My gateway')).first().fill('Renamed gateway')
  await openSettings(me, 'mcp'); await me.locator('[data-settings-row^="mcp:"]').first().click()
  const keyField = pe.getByPlaceholder('sk-…'), tokenField = me.getByPlaceholder('Optional')
  check('open editors, unlocked: the key and token are loaded', (await keyField.inputValue()) === KEY && (await tokenField.inputValue()) === TOKEN)
  await a.getByRole('button', { name: 'Lock now' }).click()
  await until('locked', async () => settled(a, 'locked'))
  const cleared = await until('editors cleared', async () => (await keyField.inputValue()) === '' && (await tokenField.inputValue()) === '', 5000).then(() => true, () => false)
  check('lock from another panel: both open editors clear the key and token', cleared)
  const fieldsHold = await Promise.all([pe, me].map(p => p.evaluate(vals => [...document.querySelectorAll('input, textarea')].some(e => vals.some(v => e.value.includes(v))), [KEY, TOKEN])))
  check('lock: no form field in either panel still holds a credential', !fieldsHold.some(Boolean))
  for (const [p, what] of [[pe, 'provider'], [me, 'MCP']]) {
    check(`lock: the ${what} editor turns off Test, Save, reveal and the field`,
      await p.getByRole('button', { name: 'Test connection' }).isDisabled() &&
      await p.getByRole('button', { name: 'Save', exact: true }).isDisabled() &&
      await p.getByRole('button', { name: /Show (key|token)/ }).isDisabled() &&
      await p.getByPlaceholder(what === 'provider' ? 'sk-…' : 'Optional').isDisabled())
  }
  check('lock: the unrelated edit (the name) is kept', (await pe.getByPlaceholder('My gateway').inputValue()) === 'Renamed gateway')
  await shot(pe, '09-provider-editor-locked-while-open')
  requests.clear()
  await pe.getByRole('button', { name: 'Save', exact: true }).click({ force: true }).catch(() => {})
  check('lock: nothing is sent from a locked editor', requests.all().length === 0)
  // Unlock again: the key comes back into the editor, the name edit is still there.
  await a.getByRole('button', { name: 'Unlock' }).click()
  await submit(a, [['[data-lock-current]', PASS]], 'Unlock')
  await until('unlocked', async () => settled(a, 'unlocked'), 30000)
  check('unlock: the open editor has its key again and keeps the name edit', await until('key back', async () => (await keyField.inputValue()) === KEY, 5000).then(() => true, () => false) && (await pe.getByPlaceholder('My gateway').inputValue()) === 'Renamed gateway')
  await pe.close(); await me.close()

  // --- Change and remove ---------------------------------------------------------------------------
  await a.getByRole('button', { name: 'Change passphrase' }).click()
  await submit(a, [['[data-lock-current]', 'wrong-passphrase'], ['[data-lock-new]', PASS2], ['[data-lock-confirm]', PASS2]], 'Change passphrase')
  check('change: the wrong current passphrase is refused', /not right/.test(await a.locator('[data-editor-error]').innerText()))
  await submit(a, [['[data-lock-current]', PASS], ['[data-lock-new]', PASS2], ['[data-lock-confirm]', PASS2]], 'Change passphrase')
  await until('changed', async () => !(await a.locator('[data-lock-form]').count()), 30000)
  check('change: still on, nothing plaintext, neither passphrase stored', (await state(a)) === 'unlocked' && (await plain()).length === 0 && (await plain('session')).every(k => !/passphrase/.test(k)), `${await plain()} / ${await plain('session')}`)
  await a.getByRole('button', { name: 'Lock now' }).click()
  await a.getByRole('button', { name: 'Unlock' }).click()
  await submit(a, [['[data-lock-current]', PASS]], 'Unlock')
  check('change: the old passphrase no longer unlocks', /not right/.test(await a.locator('[data-editor-error]').innerText()))
  await submit(a, [['[data-lock-current]', PASS2]], 'Unlock')
  await until('unlocked', async () => settled(a, 'unlocked'), 30000)
  await a.getByRole('button', { name: 'Remove passphrase' }).click()
  check('remove: explains what becomes readable', /become readable/.test(await a.locator('[data-lock-form]').innerText()))
  await shot(a, '08-passphrase-remove')
  await submit(a, [['[data-lock-current]', PASS2]], 'Remove passphrase')
  await until('off', async () => settled(a, 'off'), 30000)
  check('remove: off, and the key, token and secret are readable again (the documented default)', JSON.stringify((await plain()).sort()) === JSON.stringify(['MCP token', 'provider key', 'vault secret']), String(await plain()))
  await closeSettings(a)
  requests.clear()
  await askChat(a, 'What is in my vault?')
  check('after removal: chats work with the key', requests.sentKey(KEY))
} catch (e) {
  check('run completed', false, e.stack ?? e)
} finally {
  await ctx?.close().catch(() => {})
  rmSync(profile, { recursive: true, force: true })
  mock.server.close(); mcp.server.close()
}
const failed = results.filter(r => !r.ok).length
console.log(`\n${results.length - failed}/${results.length} passed`)
process.exit(failed ? 1 : 0)
