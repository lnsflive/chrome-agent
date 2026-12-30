// Save failures, recovery and two-panel behaviour in the real extension UI. Concurrency orderings
// and migration are covered exactly in tests/storage.test.ts; this checks what users see: the banner,
// Not saved rows, recovered drafts in the prompt, Settings editors keeping their edits, and two open
// panels showing the same state. Run after `pnpm build`: node tests/e2e-storage.mjs
import { chromium } from 'playwright-core'
import { replies, startMockMcp, startMockProvider } from './mock-provider.mjs'
import { closeSettings, openSettings, settingsSection } from './settings-nav.mjs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const dist = resolve(import.meta.dirname, '../dist')
const exe = process.env.CA_CHROME ?? `${process.env.HOME}/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome`
const mock = await startMockProvider()
const mcp = await startMockMcp()
const profile = mkdtempSync(join(tmpdir(), 'ca-storage-'))
const ctx = await chromium.launchPersistentContext(profile, {
  executablePath: exe, headless: true,
  args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`, '--headless=new']
})

const results = []
const check = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail && !ok ? ' — ' + String(detail).replace(/\s+/g, ' ').slice(0, 240) : ''}`) }

// --- Helpers --------------------------------------------------------------------------------------

// Installed in a panel: fail or hold chosen chrome.storage writes, by area, operation and key.
// A held write waits until the test opens its gate; `held(name)` says whether it is waiting.
function FAULTS() {
  if (window.__faults) return
  const real = {}
  for (const a of ['local', 'session']) for (const op of ['set', 'remove']) real[`${a}.${op}`] = chrome.storage[a][op].bind(chrome.storage[a])
  const rules = [], gates = {}
  window.__faults = {
    fail: (area, op, match, times, message) => rules.push({ area, op, match, times: times ?? Infinity, message }),
    hold: (area, op, match, name) => rules.push({ area, op, match, times: 1, gate: name }),
    open: name => gates[name]?.release(),
    held: name => !!gates[name]?.waiting,
    // Rules still waiting to fail an operation (a one-shot rule is used up once it has failed one).
    pending: () => rules.filter(r => !r.gate && r.times > 0).length,
    clear: () => { rules.length = 0; for (const g of Object.values(gates)) g.release() }
  }
  for (const a of ['local', 'session']) for (const op of ['set', 'remove']) {
    chrome.storage[a][op] = async arg => {
      const keys = op === 'set' ? Object.keys(arg) : [].concat(arg)
      for (const r of rules) {
        if (r.area !== a || r.op !== op || r.times <= 0 || !keys.some(k => new RegExp(r.match).test(k))) continue
        r.times--
        if (r.gate) { await new Promise(res => { gates[r.gate] = { waiting: true, release: () => { gates[r.gate].waiting = false; res() } } }); continue }
        throw new Error(r.message ?? 'QUOTA_BYTES quota exceeded')
      }
      return real[`${a}.${op}`](arg)
    }
  }
}
const faults = (page, fn, ...args) => page.evaluate(([fn, args]) => window.__faults[fn](...args), [fn, args])

// Storage as the app reads it: listed chats (tombstones win) with message counts and drafts.
let sw
const readStore = () => sw.evaluate(async () => {
  const all = await chrome.storage.local.get(null)
  const deleted = new Set(Object.keys(all).filter(k => k.startsWith('deleted:')).map(k => k.slice(8)))
  const chats = Object.keys(all).filter(k => k.startsWith('meta:')).map(k => k.slice(5))
    .filter(id => !deleted.has(id) && all[`chat:${id}:${all[`meta:${id}`].rev}`])
    .map(id => { const m = all[`meta:${id}`]; return { id, title: all[`title:${id}`] ?? m.title, pinned: `pin:${id}` in all, count: all[`chat:${id}:${m.rev}`].messages.length, draft: all[`draft:${id}`] } })
  return { chats, deleted: [...deleted], openChat: all.openChat }
})

// Wait until fn() is truthy: polls state, never a fixed delay.
async function until(what, fn, timeout = 15000) {
  const end = Date.now() + timeout
  for (;;) {
    const v = await fn().catch(() => false)
    if (v) return v
    if (Date.now() > end) throw new Error(`timed out: ${what}`)
    await new Promise(r => setTimeout(r, 50))
  }
}

let extId
async function openPanel() {
  const page = await ctx.newPage()
  await page.setViewportSize({ width: 420, height: 800 })
  await page.goto(`chrome-extension://${extId}/sidepanel.html`)
  await page.locator('[data-chat-id], [data-chat-status]').first().waitFor()
  await page.evaluate(FAULTS)
  return page
}
const chatIdOf = page => page.locator('[data-chat-id]').getAttribute('data-chat-id')
const banner = page => page.locator('[data-save-failures]')
const prompt = page => page.getByPlaceholder(/Ask about/)

// A new chat, once storage has it as the open chat (so later reads are about this chat).
async function newChat(page) {
  await page.locator('header').getByRole('button', { name: 'New chat', exact: true }).click()
  const id = await chatIdOf(page)
  await until('new chat remembered', async () => (await readStore()).openChat === id)
  return id
}
async function ask(page, text) {
  const before = await page.locator('article').count()
  await prompt(page).fill(text)
  await prompt(page).press('Enter')
  await until('reply', async () => (await page.locator('article').count()) >= before + 2 && (await page.locator('[data-chat-status]').getAttribute('data-chat-status')) === 'ready')
}
// Open a chat from the sidebar by id.
async function openChat(page, id) {
  await page.getByRole('button', { name: 'Toggle sidebar' }).click()
  await page.locator(`[data-chat-row="${id}"] button`).first().click()
  await until(`chat ${id} open`, async () => (await chatIdOf(page)) === id)
}
async function deleteOpenChat(page) {
  await page.getByRole('button', { name: 'Chat actions' }).click()
  await page.getByRole('menuitem', { name: 'Delete' }).click()
  await page.locator('[data-confirm-delete]').click()
}
const storedChat = async id => (await readStore()).chats.find(c => c.id === id)

// --- Setup ----------------------------------------------------------------------------------------

let one, two
try {
  sw = ctx.serviceWorkers()[0] ?? await ctx.waitForEvent('serviceworker')
  extId = new URL(sw.url()).host
  one = await ctx.newPage()
  await one.setViewportSize({ width: 420, height: 800 })
  await one.goto(`chrome-extension://${extId}/sidepanel.html`)
  await one.getByRole('button', { name: 'Add provider' }).click()
  await one.getByRole('menuitem', { name: 'Custom / gateway' }).click()
  await one.getByPlaceholder('My gateway').fill('Test gateway')
  await one.getByPlaceholder('https://api.openai.com/v1').fill(mock.url)
  await one.getByPlaceholder('sk-…').fill('mock-key-not-secret')
  await one.getByRole('button', { name: 'Save' }).click()
  await one.getByText('Test gateway').first().waitFor()
  await closeSettings(one)
  await one.getByRole('button', { name: 'Choose model' }).click()
  await one.getByRole('option', { name: /^demo-claude/ }).click()
  await one.evaluate(FAULTS)

  // --- 1. Sustained failure: named, explained, kept across Settings and chat switches --------------
  {
    const id = await newChat(one)
    await faults(one, 'fail', 'local', 'set', `^chat:${id}:`)
    await ask(one, 'What tabs do I have open?')
    await banner(one).waitFor()
    const text = await banner(one).innerText()
    check('sustained failure: banner names the chat and the cause, offers Retry and Export', /Storage is full/.test(text) && /This chat/.test(text) && /Closing the panel loses them/.test(text) && await banner(one).getByRole('button', { name: 'Retry' }).isVisible() && await banner(one).getByRole('button', { name: 'Export this chat' }).isVisible(), text)
    check('sustained failure: the banner does not quote the storage error', !/QUOTA_BYTES/.test(text))
    await banner(one).getByRole('button', { name: 'Retry' }).click()
    await until('retry finished', async () => !(await banner(one).getByRole('button', { name: /Retrying/ }).count()))
    check('sustained failure: Retry while still failing keeps the banner and stores nothing', await banner(one).isVisible() && !(await storedChat(id)))
    await openSettings(one)
    check('sustained failure: one banner shows over Settings', (await banner(one).count()) === 1 && await banner(one).isVisible())
    await closeSettings(one)
    check('sustained failure: the chat survives a trip to Settings', (await one.locator('article').count()) === 2 && (await chatIdOf(one)) === id)
    await newChat(one)
    check('sustained failure: switching chats leaves the banner up', await banner(one).isVisible())
    await one.getByRole('button', { name: 'Toggle sidebar' }).click()
    const row = one.locator(`[data-chat-row="${id}"]`)
    check('sustained failure: the chat is listed as Not saved', await row.locator('[data-unsaved]').isVisible())
    await row.locator('button').first().click()
    await until('unsaved chat reopened', async () => (await chatIdOf(one)) === id)
    check('sustained failure: reopening it shows its messages from memory', (await one.locator('article').count()) === 2)
    await faults(one, 'clear')
    await banner(one).getByRole('button', { name: 'Retry' }).click()
    await banner(one).waitFor({ state: 'hidden' })
    check('sustained failure: Retry after recovery saves the chat and clears the banner', (await storedChat(id))?.count === 2)
  }

  // --- 2. One-shot, non-quota failure: cleared by the next save of the same chat -------------------
  {
    const id = await newChat(one)
    await faults(one, 'fail', 'local', 'set', `^chat:${id}:`, 1, 'IO error: disk read-only')
    await prompt(one).fill('What tabs do I have open?')
    await prompt(one).press('Enter')
    await banner(one).waitFor()
    const text = await banner(one).innerText()
    check('one-shot failure: reported without blaming storage space or quoting the error', /could not be saved/.test(text) && !/Storage is full/.test(text) && !/read-only/.test(text), text)
    await until('reply and its save', async () => (await storedChat(id))?.count === 2)
    await banner(one).waitFor({ state: 'hidden' })
    check('one-shot failure: the save when the reply finishes stores the chat and clears the banner', true)
  }

  // --- 2b. When the question is saved: before the reply finishes, for a send and for an edit --------
  {
    const id = await newChat(one)
    replies.hold()
    await prompt(one).fill('What tabs do I have open?')
    await prompt(one).press('Enter')
    await until('reply streaming and held', async () => replies.waiting() > 0)
    const early = await until('question saved', async () => (await storedChat(id))?.count === 1 && await storedChat(id))
    check('the question is saved while the reply is still streaming', early.count === 1 && (await one.locator('[data-chat-status]').getAttribute('data-chat-status')) !== 'ready')
    replies.release()
    await until('reply saved', async () => (await storedChat(id))?.count === 2)

    // Edit and resend: the replacement is saved before its reply finishes, and what came after is gone.
    replies.hold()
    const user = one.locator('article').first()
    await user.hover()
    await user.getByRole('button', { name: 'Edit message' }).click()
    await one.locator('[data-edit-message] textarea').fill('What tabs are open now?')
    await one.locator('[data-edit-message]').getByRole('button', { name: 'Send' }).click()
    await until('edited reply held', async () => replies.waiting() > 0)
    const edited = await until('replacement saved', async () => {
      const m = await sw.evaluate(async id => { const all = await chrome.storage.local.get(null); return all[`chat:${id}:${all[`meta:${id}`].rev}`].messages.map(x => x.parts.map(p => p.text).join('')) }, id)
      return m.length === 1 && m[0] === 'What tabs are open now?' && m
    })
    check('an edited question is saved before its reply finishes, replacing what came after', !!edited)
    replies.release()
    await until('edited reply saved', async () => (await storedChat(id))?.count === 2)

    // A failed first save recovers on finish (the question is saved while held, and that save fails).
    const id2 = await newChat(one)
    replies.hold()
    await faults(one, 'fail', 'local', 'set', `^chat:${id2}:`, 1, 'IO error: disk read-only')
    await prompt(one).fill('What tabs do I have open?')
    await prompt(one).press('Enter')
    await until('held', async () => replies.waiting() > 0)
    await banner(one).waitFor()
    check('a failed save of the question shows before the reply finishes', !(await storedChat(id2)))
    replies.release()
    await until('recovered on finish', async () => (await storedChat(id2))?.count === 2)
    await banner(one).waitFor({ state: 'hidden' })
    check('the save when the reply finishes recovers it', true)

    // Temporary: nothing saved, before or after the reply.
    const beforeKeys = (await readStore()).chats.length
    await one.getByRole('button', { name: 'Temporary chat' }).click()
    await one.locator('[data-temporary-chat]').waitFor()
    replies.hold()
    await prompt(one).fill('What tabs do I have open?')
    await prompt(one).press('Enter')
    await until('held', async () => replies.waiting() > 0)
    const during = (await readStore()).chats.length
    replies.release()
    await until('temporary reply done', async () => (await one.locator('[data-chat-status]').getAttribute('data-chat-status')) === 'ready' && (await one.locator('article').count()) === 2)
    const tmpId = await one.locator('[data-chat-status]').getAttribute('data-chat-id')
    const leaked = await sw.evaluate(async () => Object.keys(await chrome.storage.local.get(null)).filter(k => /^(chat|meta|draft):/.test(k)).length)
    check('a temporary chat is not saved before or after its reply', during === beforeKeys && (await readStore()).chats.length === beforeKeys && tmpId === null, `${during} ${beforeKeys} ${leaked}`)
    await one.getByRole('button', { name: 'Leave temporary chat' }).click()
  }

  // --- 3. Draft recovery: kept in the prompt, retried, and back after reopening by chat id ----------
  {
    const id = await newChat(one)
    await ask(one, 'What tabs do I have open?')
    await faults(one, 'fail', 'local', 'set', `^draft:${id}$`)
    await prompt(one).fill('half-typed question')
    await banner(one).waitFor()
    check('draft failure: reported as what you typed here', /What you typed here/.test(await banner(one).innerText()))
    // An unrelated save succeeds: the permission mode.
    await one.getByRole('button', { name: 'Permission mode' }).click()
    await one.getByRole('menuitemcheckbox', { name: /Manual/ }).click()
    await one.keyboard.press('Escape')
    await until('mode saved', async () => (await sw.evaluate(async () => (await chrome.storage.local.get('pref:permissionMode'))['pref:permissionMode'])) === 'manual')
    check('draft failure: an unrelated successful save does not clear the warning', await banner(one).isVisible())
    // Switch away and back: the unsaved draft comes back from memory.
    const other = await newChat(one)
    check('draft failure: the other chat starts with an empty prompt', (await prompt(one).inputValue()) === '' && other !== id)
    await openChat(one, id)
    check('draft failure: switching back restores the typed text', (await prompt(one).inputValue()) === 'half-typed question')
    await faults(one, 'clear')
    await banner(one).getByRole('button', { name: 'Retry' }).click()
    await banner(one).waitFor({ state: 'hidden' })
    check('draft failure: Retry stores the draft for that chat', (await storedChat(id))?.draft === 'half-typed question')
    const reopened = await openPanel()
    await openChat(reopened, id)
    check('draft failure: a newly opened panel shows the draft in that chat\'s prompt', (await prompt(reopened).inputValue()) === 'half-typed question')
    await reopened.close()
    await prompt(one).fill('')
    await until('draft cleared', async () => !(await storedChat(id))?.draft)
  }

  // --- 4. Settings editors keep unsaved edits after a failed save -----------------------------------
  {
    await openSettings(one, 'providers')
    await one.getByRole('button', { name: 'Edit Test gateway' }).click()
    await one.getByPlaceholder('My gateway').fill('Renamed gateway')
    await faults(one, 'fail', 'local', 'set', '^provider:')
    await one.getByRole('button', { name: 'Save' }).click()
    await banner(one).waitFor()
    check('provider editor: a failed save keeps the editor open with the edit', (await one.getByPlaceholder('My gateway').inputValue()) === 'Renamed gateway' && /Renamed gateway|Test gateway/.test(await banner(one).innerText()), `${await one.getByPlaceholder('My gateway').inputValue().catch(() => 'no editor')} | ${await banner(one).innerText()}`)
    const stillOld = await sw.evaluate(async () => Object.values(await chrome.storage.local.get(null)).filter(v => v && v.baseUrl).map(v => v.name))
    check('provider editor: storage still has the old provider', JSON.stringify(stillOld) === '["Test gateway"]', JSON.stringify(stillOld))
    await faults(one, 'clear')
    await one.getByRole('button', { name: 'Save' }).click()
    await one.getByPlaceholder('My gateway').waitFor({ state: 'detached' })
    const renamed = await sw.evaluate(async () => Object.values(await chrome.storage.local.get(null)).filter(v => v && v.baseUrl).map(v => v.name))
    check('provider editor: saving again from the editor stores the edit and clears the notice', JSON.stringify(renamed) === '["Renamed gateway"]' && !(await banner(one).count()), JSON.stringify(renamed))

    // MCP server editor, failure in session storage (token not remembered).
    await settingsSection(one, 'mcp')
    await one.getByRole('button', { name: 'Add MCP server' }).click()
    await one.getByPlaceholder('my-service').fill('notes')
    await one.getByPlaceholder('https://example.com/mcp').fill(mcp.url)
    await one.getByPlaceholder('Optional').fill(mcp.token)
    const remember = one.getByRole('switch', { name: 'Remember token on this device' })
    if ((await remember.getAttribute('aria-checked')) === 'true') await remember.click()
    await until('token set to session only', async () => (await remember.getAttribute('aria-checked')) === 'false')
    await faults(one, 'fail', 'session', 'set', '^cred:')
    await one.getByRole('button', { name: 'Save' }).click()
    await banner(one).waitFor()
    check('MCP editor: a failed session-storage save keeps the editor and its fields', (await one.getByPlaceholder('my-service').inputValue()) === 'notes' && (await one.getByPlaceholder('https://example.com/mcp').inputValue()) === mcp.url)
    const orphan = await sw.evaluate(async () => [...Object.keys(await chrome.storage.local.get(null)), ...Object.keys(await chrome.storage.session.get(null))].filter(k => k.startsWith('mcp:')))
    check('MCP editor: nothing half-saved', orphan.length === 0, JSON.stringify(orphan))
    await faults(one, 'clear')
    await one.getByRole('button', { name: 'Save' }).click()
    await one.getByPlaceholder('my-service').waitFor({ state: 'detached' })
    const saved = await sw.evaluate(async () => { const l = await chrome.storage.local.get(null), s = await chrome.storage.session.get(null); const m = Object.entries(l).find(([k]) => k.startsWith('mcp:'))?.[1]; return { name: m?.name, session: m && `cred:${m.id}` in s, local: m && `cred:${m.id}` in l } })
    check('MCP editor: saving again stores the server with its token in session storage only', saved.name === 'notes' && saved.session && !saved.local && !(await banner(one).count()), JSON.stringify(saved))

    // Instructions: a failed save keeps the text in the box.
    await settingsSection(one, 'instructions')
    const box = one.getByPlaceholder(/Added to every conversation/)
    await faults(one, 'fail', 'local', 'set', '^pref:systemPrompt$')
    await box.fill('Answer briefly.')
    await one.getByRole('button', { name: 'Save', exact: true }).click()
    await banner(one).waitFor()
    check('instructions: a failed save keeps the typed text', (await box.inputValue()) === 'Answer briefly.' && /Custom instructions/.test(await banner(one).innerText()), `${await box.inputValue()} | ${await banner(one).innerText()}`)
    await faults(one, 'clear')
    await banner(one).getByRole('button', { name: 'Retry' }).click()
    await banner(one).waitFor({ state: 'hidden' })
    check('instructions: Retry stores them', (await sw.evaluate(async () => (await chrome.storage.local.get('pref:systemPrompt'))['pref:systemPrompt'])) === 'Answer briefly.')
    await closeSettings(one)
  }

  // --- 5. Two panels: both show each other's changes, and a delete is final everywhere --------------
  {
    two = await openPanel()
    // Settings changed in both panels, overlapping: panel one's write is held while panel two writes.
    await faults(one, 'hold', 'local', 'set', '^pref:permissionMode$', 'mode')
    await one.getByRole('button', { name: 'Permission mode' }).click()
    await one.getByRole('menuitemcheckbox', { name: /Full access/ }).click()
    await one.keyboard.press('Escape')
    await until('panel one write held', () => faults(one, 'held', 'mode'))
    await openSettings(two, 'instructions')
    const box = two.getByPlaceholder(/Added to every conversation/)
    await box.fill('Use metric units.')
    await two.getByRole('button', { name: 'Save', exact: true }).click()
    await until('panel two saved', async () => (await sw.evaluate(async () => (await chrome.storage.local.get('pref:systemPrompt'))['pref:systemPrompt'])) === 'Use metric units.')
    await faults(one, 'open', 'mode')
    await until('both panels show both changes', async () =>
      (await one.locator('[data-permission-mode]').getAttribute('data-permission-mode')) === 'full' &&
      (await two.locator('[data-permission-mode]').getAttribute('data-permission-mode')) === 'full')
    await openSettings(one, 'instructions')
    check('two panels: overlapping settings changes are both kept and both panels show them', (await one.getByPlaceholder(/Added to every conversation/).inputValue()) === 'Use metric units.')
    await closeSettings(one)
    await closeSettings(two)

    // A rename in one panel shows in the other.
    const shared = await newChat(one)
    await ask(one, 'What tabs do I have open?')
    await one.getByRole('button', { name: 'Chat actions' }).click()
    await one.getByRole('menuitem', { name: 'Rename' }).click()
    await one.locator('input[data-rename-input]').fill('Shared chat')
    await one.locator('input[data-rename-input]').press('Enter')
    await two.getByRole('button', { name: 'Toggle sidebar' }).click()
    await until('rename reaches panel two', async () => /Shared chat/.test(await two.locator(`[data-chat-row="${shared}"]`).innerText()))
    check('two panels: a rename in one panel is listed in the other', true)
    await two.keyboard.press('Escape')

    // The same chat continued in both panels: neither conversation is lost.
    await openChat(two, shared)
    await faults(one, 'hold', 'local', 'set', `^chat:${shared}:`, 'same')
    await prompt(one).fill('What tabs do I have open?')
    await prompt(one).press('Enter')
    await until('panel one save held', () => faults(one, 'held', 'same'))
    await ask(two, 'What tabs do I have open?')
    await faults(one, 'open', 'same')
    await until('both panels ready', async () => (await one.locator('[data-chat-status]').getAttribute('data-chat-status')) === 'ready')
    const resolved = await until('conflict resolved into two chats', async () => {
      await one.getByRole('button', { name: 'Toggle sidebar' }).click(); await one.keyboard.press('Escape')
      const st = await readStore()
      const branch = st.chats.find(c => /from another window/.test(c.title))
      return branch && st.chats.find(c => c.id === shared)?.count >= 4 && branch.count >= 4 ? branch : null
    })
    check('two panels: the same chat continued in both keeps both conversations', !!resolved)
    await two.getByRole('button', { name: 'Toggle sidebar' }).click()
    await until('branch listed in panel two', async () => (await two.locator('[data-recents] li', { hasText: 'from another window' }).count()) === 1)
    check('two panels: both panels list the kept conversation', (await one.locator('[data-recents] li', { hasText: 'from another window' }).count()) <= 1)
    await two.keyboard.press('Escape')

    // Delete in one panel while the other panel's save of that chat is in flight.
    const victim = await newChat(one)
    await ask(one, 'What tabs do I have open?')
    await openChat(two, victim)
    await faults(two, 'hold', 'local', 'set', `^chat:${victim}:`, 'late')
    await prompt(two).fill('What tabs do I have open?')
    await prompt(two).press('Enter')
    await until('panel two save held', () => faults(two, 'held', 'late'))
    await deleteOpenChat(one)
    await until('deleted', async () => (await readStore()).deleted.includes(victim))
    await faults(two, 'open', 'late')
    await until('panel two settled', async () => (await two.locator('[data-chat-status]').getAttribute('data-chat-status')) === 'ready')
    await two.getByRole('button', { name: 'Toggle sidebar' }).click()
    await until('sweep', async () => !(await sw.evaluate(async id => Object.keys(await chrome.storage.local.get(null)).some(k => k.startsWith(`chat:${id}:`) || k === `meta:${id}`), victim)))
    check('two panels: a save in flight cannot bring back a chat deleted in the other panel', !(await storedChat(victim)) && !(await two.locator(`[data-chat-row="${victim}"]`).count()))
    await two.keyboard.press('Escape')
    const fresh = await openPanel()
    check('two panels: a newly opened panel does not list or reopen the deleted chat', (await chatIdOf(fresh)) !== victim && !(await fresh.locator(`[data-chat-row="${victim}"]`).count()))
    await fresh.close()
  }

  // --- 6. A failed deletion keeps everything; it is never retried on its own ------------------------
  {
    const id = await newChat(one)
    await faults(one, 'fail', 'local', 'set', `^chat:${id}:`)
    await ask(one, 'What tabs do I have open?')
    await banner(one).waitFor()
    await faults(one, 'fail', 'local', 'set', `^deleted:${id}$`)
    await one.getByRole('button', { name: 'Toggle sidebar' }).click()
    await one.locator(`[data-chat-row="${id}"]`).getByRole('button', { name: /^Actions for / }).click()
    await one.getByRole('menuitem', { name: 'Delete' }).click()
    await one.locator('[data-confirm-delete]').click()
    const toastText = await until('delete failure explained', async () => { const t = await one.locator('body').innerText(); return /Chat not deleted/.test(t) && t })
    if (await one.locator('[data-recents]').isVisible()) await one.getByRole('button', { name: 'Close sidebar' }).click()
    await one.locator('[data-recents]').waitFor({ state: 'hidden' })
    check('failed delete: says so and how to delete again; the chat stays open with its unsaved messages', /Delete it again from its menu/.test(toastText) && (await chatIdOf(one)) === id && (await one.locator('article').count()) === 2)
    check('failed delete: the banner lists only the save, not the delete', /This chat/.test(await banner(one).innerText()) && !/Deleting a chat/.test(await banner(one).innerText()))
    await faults(one, 'clear')
    await banner(one).getByRole('button', { name: 'Retry' }).click()
    await until('chat saved by Retry', async () => (await storedChat(id))?.count === 2)
    await one.waitForTimeout(500)
    check('failed delete: Retry saves the chat and does not delete it', (await storedChat(id))?.count === 2 && !(await readStore()).deleted.includes(id) && !(await banner(one).count()))
    // Deleting again through the normal confirmation works.
    await deleteOpenChat(one)
    await until('deleted again', async () => (await readStore()).deleted.includes(id))
    check('failed delete: deleting again from the menu deletes it', !(await storedChat(id)))
    // And a chat whose delete failed can still be saved.
    const kept = await newChat(one)
    await ask(one, 'What tabs do I have open?')
    await faults(one, 'fail', 'local', 'set', `^deleted:${kept}$`, 1)
    await deleteOpenChat(one)
    await until('delete failed', async () => (await faults(one, 'pending')) === 0)
    await faults(one, 'clear')
    await ask(one, 'What tabs do I have open?')
    await until('saved after failed delete', async () => (await storedChat(kept))?.count === 4)
    check('failed delete: later saves of that chat still work', (await chatIdOf(one)) === kept && !(await readStore()).deleted.includes(kept))
  }
} catch (e) {
  check('run completed', false, String(e.message ?? e).split('\n').slice(0, 3).join(' | '))
} finally {
  await ctx.close()
  mock.server.close(); mcp.server?.close?.()
  rmSync(profile, { recursive: true, force: true })
}
const failed = results.filter(r => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
process.exit(failed.length ? 1 : 0)
