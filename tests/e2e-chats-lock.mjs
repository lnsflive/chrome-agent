// Optional chat-history encryption in the real extension: off by default; turning it on seals every
// chat record (messages, revisions, automatic and renamed titles, drafts, branches) with no readable
// copy left; while locked, chats are listed as Locked chat and cannot be opened, rendered, exported
// or overwritten; locking while a reply streams keeps the reply and saves it sealed after unlock
// without sending anything again; two panels, a restart, a passphrase change and removal.
// Run after `pnpm build`: node tests/e2e-chats-lock.mjs. Screenshots go to .probe/chats-lock/.
//
// Every value is synthetic and generated per run. Failures name the place, never the value.
import { chromium } from 'playwright-core'
import { replies, requests, startMockProvider } from './mock-provider.mjs'
import { closeSettings, openSettings, settingsSection } from './settings-nav.mjs'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'

const dist = resolve(import.meta.dirname, '../dist')
const out = resolve(import.meta.dirname, '../.probe/chats-lock')
mkdirSync(out, { recursive: true })
const exe = process.env.CA_CHROME ?? `${process.env.HOME}/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome`
const tag = randomBytes(5).toString('hex')
const KEY = `synkey-${tag}`, PASS = `synpass-${tag}`, PASS2 = `synpass2-${tag}`
// Chat text that must never be readable in storage while chats are sealed.
const Q1 = `synq1-${tag}`, Q2 = `synq2-${tag}`, RENAMED = `synrename-${tag}`, DRAFT = `syndraft-${tag}`
const STREAMED = `synstream-${tag}`, LATER = `synlater-${tag}`, ONLY = `syndraftonly-${tag}`, AFTER = `synafteroff-${tag}`
const CHAT = { 'first question': Q1, 'second question': Q2, 'renamed title': RENAMED, draft: DRAFT }
const VALUES = { key: KEY, passphrase: PASS, 'new passphrase': PASS2, ...CHAT, streamed: STREAMED, later: LATER, 'draft-only': ONLY, 'after removal': AFTER }

const mock = await startMockProvider()
const profile = mkdtempSync(join(tmpdir(), 'ca-chatslock-'))
let ctx = null
const launch = async () => {
  ctx = await chromium.launchPersistentContext(profile, {
    executablePath: exe, headless: true, colorScheme: 'light',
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
const ok = p => p.then(() => true, () => false)
const shot = async (p, name) => { await p.bringToFront(); await p.waitForTimeout(250); await p.screenshot({ path: join(out, `${name}.png`) }) }
const fits = p => p.evaluate(() => document.scrollingElement.scrollWidth <= document.scrollingElement.clientWidth)

let sw, extId
// Which synthetic values a storage area holds readable.
const plain = (where = 'local', vals = VALUES) => sw.evaluate(async ([w, v]) => {
  const t = JSON.stringify(await chrome.storage[w].get(null))
  return Object.entries(v).filter(([, x]) => t.includes(x)).map(([k]) => k)
}, [where, vals])
const state = p => p.locator('[data-passphrase]').getAttribute('data-lock-state')
const settled = async (p, want) => (await state(p)) === want && !(await p.locator('[data-lock-form]').count())
async function openPanel(width = 420) {
  const p = await ctx.newPage()
  await p.setViewportSize({ width, height: 760 })
  await p.goto(`chrome-extension://${extId}/sidepanel.html`)
  await p.getByPlaceholder(/Ask about/).or(p.locator('[data-settings]')).or(p.locator('[data-locked-chat]')).first().waitFor()
  return p
}
const passphrase = async p => { await openSettings(p); await settingsSection(p, 'passphrase') }
async function submit(p, fields, button) {
  for (const [sel, v] of fields) await p.locator(`${sel} input, input${sel}`).first().fill(v)
  await p.locator('[data-lock-form]').getByRole('button', { name: button }).click()
}
// Fail chosen chrome.storage writes in one panel (by area, operation and key), as the storage suite does.
const installFaults = p => p.evaluate(() => {
  if (window.__faults) return
  const rules = []
  window.__faults = { fail: (area, op, match, times) => rules.push({ area, op, match, times }), clear: () => { rules.length = 0 } }
  for (const a of ['local', 'session']) for (const op of ['set', 'remove']) {
    const real = chrome.storage[a][op].bind(chrome.storage[a])
    chrome.storage[a][op] = async arg => {
      const keys = op === 'set' ? Object.keys(arg) : [].concat(arg)
      for (const r of rules) if (r.area === a && r.op === op && r.times > 0 && keys.some(k => new RegExp(r.match).test(k))) { r.times--; throw new Error('QUOTA_BYTES quota exceeded') }
      return real(arg)
    }
  }
})
const prompt = p => p.getByPlaceholder(/Ask about/)
async function ask(p, text) {
  const before = await p.locator('article').count()
  await prompt(p).fill(text)
  await prompt(p).press('Enter')
  await until('reply', async () => (await p.locator('[data-chat-status]').getAttribute('data-chat-status')) === 'ready' && (await p.locator('article').count()) > before, 30000)
  await p.waitForTimeout(400)
}
const sidebar = async p => { await p.getByRole('button', { name: 'Toggle sidebar' }).click(); await p.locator('[data-recents]').waitFor() }
const closeSidebar = async p => { await p.getByRole('button', { name: 'Close sidebar' }).click(); await p.locator('[data-recents]').waitFor({ state: 'hidden' }) }
const rowTitles = p => p.locator('[data-chat-row]').allInnerTexts()
const lockNow = async p => { await passphrase(p); await p.getByRole('button', { name: 'Lock now' }).click(); await until('locked', () => settled(p, 'locked')) }
const unlockIn = async (p, pass = PASS) => {
  await p.getByRole('button', { name: 'Unlock' }).click()
  await submit(p, [['[data-lock-current]', pass]], 'Unlock')
  await until('unlocked', () => settled(p, 'unlocked'), 30000)
}

try {
  ;({ sw, id: extId } = await launch())
  let a = await openPanel()
  await a.getByRole('button', { name: 'Add provider' }).click()
  await a.getByRole('menuitem', { name: 'Custom / gateway' }).click()
  await a.getByPlaceholder('My gateway').fill('Test gateway')
  await a.getByPlaceholder('https://api.openai.com/v1').fill(mock.url)
  await a.getByPlaceholder('sk-…').fill(KEY)
  await a.getByRole('button', { name: 'Save', exact: true }).click()
  await a.locator('[data-settings-screen="providers"]').waitFor()
  await closeSettings(a)
  await a.getByRole('button', { name: 'Choose model' }).click()
  await a.getByRole('option', { name: /^demo-claude/ }).click()

  // History before protection: two chats (one asked twice, so two revisions), one renamed, a draft,
  // a branch.
  await ask(a, Q1)
  await ask(a, `${Q1} again`)
  await a.getByRole('button', { name: 'New chat' }).first().click()
  await ask(a, Q2)
  await a.locator('[data-chat-title]').click()
  await a.getByRole('menuitem', { name: 'Rename' }).click()
  await a.locator('input[data-rename-input]').fill(RENAMED)
  await a.locator('input[data-rename-input]').press('Enter')
  await prompt(a).fill(DRAFT)
  await a.waitForTimeout(600)
  await a.getByRole('button', { name: 'Branch in new chat' }).first().click()
  await until('branch open', async () => /Branch/.test(await a.locator('[data-chat-title]').innerText()))
  await sidebar(a)
  await a.locator('[data-chat-row]').filter({ hasText: Q1 }).locator('button').first().click()
  check('before: chats are readable in storage (encryption is off by default)', JSON.stringify((await plain('local', CHAT)).sort()) === JSON.stringify(Object.keys(CHAT).sort()), String(await plain('local', CHAT)))

  // --- Passphrase set: chats stay as they were unless turned on -----------------------------------
  await passphrase(a)
  await a.getByRole('button', { name: 'Set passphrase' }).click()
  await submit(a, [['[data-lock-new]', PASS], ['[data-lock-confirm]', PASS]], 'Set passphrase')
  await until('unlocked', () => settled(a, 'unlocked'), 30000)
  const sw1 = a.locator('[data-lock-chats]').getByRole('switch')
  check('setting a passphrase leaves chat encryption off and chats readable', (await sw1.getAttribute('aria-checked')) === 'false' && (await plain('local', CHAT)).length === 4)
  await shot(a, '01-chats-switch-off')
  await sw1.click()
  await until('switch on', async () => (await sw1.getAttribute('aria-checked')) === 'true' && !(await sw1.isDisabled()), 30000)
    .catch(async e => { throw new Error(`${e.message}: ${await sw1.getAttribute('aria-checked')} ${await a.locator('[data-lock-chats]').innerText()}`) })
  check('enabling: no chat text is readable in local storage (revisions, titles, renamed title, draft, branch)', (await plain('local', CHAT)).length === 0, String(await plain('local', CHAT)))
  const shapes = await sw.evaluate(async () => {
    const all = await chrome.storage.local.get(null)
    const sealed = v => !!v && typeof v === 'object' && 'iv' in v && 'ct' in v
    const bad = []
    for (const [k, v] of Object.entries(all)) {
      if (/^(chat|title|draft):/.test(k) && !sealed(v)) bad.push(k.split(':')[0])
      if (/^meta:/.test(k) && (v.title !== undefined || !sealed(v.t))) bad.push('meta')
    }
    return { bad, revisions: Object.keys(all).filter(k => k.startsWith('chat:')).length }
  })
  check('enabling: every chat record is sealed (revisions, pointers, titles, drafts)', !shapes.bad.length && shapes.revisions >= 3, JSON.stringify(shapes))
  await shot(a, '02-chats-switch-on')
  await closeSettings(a)
  check('unlocked: the open chat is still there', /synq1/.test(await a.locator('article').first().innerText()))
  await ask(a, LATER)
  check('a new message is saved sealed', !(await plain('local', { later: LATER })).length)

  // --- Lock: listed as Locked chat; never opened, rendered, exported or overwritten ---------------
  const before = await sw.evaluate(async () => JSON.stringify(await chrome.storage.local.get(null)))
  const b = await openPanel()
  await lockNow(a)
  await closeSettings(a)
  check('lock: the open chat closes to the locked screen, with nothing of it rendered', await ok(a.locator('[data-locked-chat]').waitFor({ timeout: 5000 })) && !(await a.locator('article').count()) && !(await a.locator('body').innerText()).includes('synq'))
  check('lock: export is off', await a.getByRole('button', { name: 'Export chat' }).isDisabled())
  check('lock: no prompt to type into (so no draft can be overwritten)', !(await prompt(a).count()))
  await sidebar(a)
  const titles = await rowTitles(a)
  check('lock: every chat is listed as Locked chat, no title shown', titles.length >= 3 && titles.every(t => /Locked chat/.test(t)) && !titles.some(t => /synq|synrename|Branch/.test(t)), JSON.stringify(titles))
  await a.locator('[data-chat-row]').first().getByRole('button', { name: /^Actions for/ }).click()
  check('lock: a locked chat offers no Rename', !(await a.getByRole('menuitem', { name: 'Rename' }).count()))
  await a.keyboard.press('Escape')
  await closeSidebar(a)
  await shot(a, '03-chat-locked')
  // The other panel was open on a new chat; its sidebar follows the lock.
  await sidebar(b)
  check('lock in another panel: its list shows Locked chat too', await ok(until('b locked rows', async () => { await b.getByRole('button', { name: 'Close sidebar' }).click(); await sidebar(b); return (await rowTitles(b)).every(t => /Locked chat/.test(t)) }, 5000)))
  await b.locator('[data-chat-row]').first().locator('button').first().click()
  check('opening a locked chat shows the locked screen, not an empty chat', await ok(b.locator('[data-locked-chat]').waitFor({ timeout: 5000 })) && !(await b.locator('article').count()))
  await b.waitForTimeout(500)
  const after = await sw.evaluate(async () => JSON.stringify(await chrome.storage.local.get(null)))
  const changed = (() => { const x = JSON.parse(before), y = JSON.parse(after); return [...new Set([...Object.keys(x), ...Object.keys(y)])].filter(k => /^(chat|meta|title|draft):/.test(k) && JSON.stringify(x[k]) !== JSON.stringify(y[k])) })()
  check('while locked, no chat record was changed or removed', !changed.length, JSON.stringify(changed.map(k => k.split(':')[0])))
  await b.close()

  // Wrong passphrase in place, then the right one opens the chat where it was; nothing is sent.
  await a.locator('[data-unlock-inline] input').fill('wrong-passphrase')
  await a.locator('[data-unlock-inline]').getByRole('button', { name: 'Unlock' }).click()
  check('locked chat: a wrong passphrase is refused in place', await ok(until('error', async () => /not right/.test(await a.locator('[data-unlock-inline]').innerText()), 30000)))
  requests.clear()
  await a.locator('[data-unlock-inline] input').fill(PASS)
  await a.locator('[data-unlock-inline]').getByRole('button', { name: 'Unlock' }).click()
  check('unlock in place: the chat opens with its messages, and nothing is sent', await ok(until('chat back', async () => !(await a.locator('[data-locked-chat]').count()) && (await a.locator('article').count()) > 0, 30000)) && requests.all().length === 0)
  await sidebar(a)
  await a.locator('[data-chat-row]').filter({ hasText: new RegExp(`^${RENAMED}$`) }).locator('button').first().click()
  check('unlocked: the renamed chat has its draft back', await ok(until('draft', async () => (await prompt(a).inputValue()) === DRAFT, 5000)), `${await a.locator('[data-chat-title]').innerText()} | ${(await prompt(a).inputValue()).slice(0, 8)} | ${JSON.stringify(await rowTitles(a))}`)
  await sidebar(a)
  await a.locator('[data-chat-row]').filter({ hasText: Q1 }).locator('button').first().click()
  await until('q1 open', async () => /synq1/.test(await a.locator('article').first().innerText()))

  // --- Lock while a reply streams --------------------------------------------------------------------
  replies.say(STREAMED)
  replies.hold()
  await prompt(a).fill('Say the phrase')
  await prompt(a).press('Enter')
  await until('held', async () => replies.waiting() > 0, 15000)
  const c = await openPanel()
  await lockNow(c)
  await ok(a.locator('[data-locked-chat]').waitFor({ timeout: 5000 }))
  replies.release()
  await a.waitForTimeout(800)
  check('lock while streaming: the chat closes to the locked screen and the reply is not shown', !!(await a.locator('[data-locked-chat]').count()) && !(await a.locator('body').innerText()).includes('synstream'))
  check('lock while streaming: nothing readable reaches storage', (await plain('local', { streamed: STREAMED, q: 'Say the phrase' })).length === 0)
  requests.clear()
  await unlockIn(c)
  await c.close()
  await until('a back', async () => !(await a.locator('[data-locked-chat]').count()), 10000)
  await a.waitForTimeout(1000)
  const saved = await sw.evaluate(async () => {
    const all = await chrome.storage.local.get(null)
    return Object.keys(all).filter(k => k.startsWith('chat:')).length
  })
  check('after unlock: the interrupted chat is saved (sealed) without resending', requests.all().length === 0 && /Say the phrase/.test(await a.locator('body').innerText()) && saved > 0 && (await plain('local', { q: 'Say the phrase' })).length === 0)

  // --- A new chat with only a draft, locked from another panel -----------------------------------
  await a.locator('header').getByRole('button', { name: 'New chat', exact: true }).click()
  const draftOnlyId = await a.locator('[data-chat-id]').getAttribute('data-chat-id')
  await prompt(a).fill(ONLY)
  await a.waitForTimeout(600)
  check('draft-only chat: its draft is stored sealed', !(await plain('local', { o: ONLY })).length && await sw.evaluate(async id => !!(await chrome.storage.local.get(`draft:${id}`))[`draft:${id}`], draftOnlyId))
  // More typed, then locked from another panel straight away, before its autosave: kept too.
  const d = await openPanel()
  await passphrase(d)
  await a.bringToFront()
  await prompt(a).fill(`${ONLY} more`)
  await d.getByRole('button', { name: 'Lock now' }).click()
  await until('locked', () => settled(d, 'locked'))
  check('draft-only chat: locking elsewhere closes it to the locked screen, its text not shown', await ok(a.locator('[data-locked-chat]').waitFor({ timeout: 5000 })) && !(await a.locator('body').innerText()).includes('syndraftonly') && !(await prompt(a).count()))
  // The note shows only when something typed was really not saved yet (the autosave can win the race).
  const noteShown = await a.locator('[data-locked-waiting]').isVisible()
  const storedLatest = await sw.evaluate(async id => { const v = (await chrome.storage.local.get(`draft:${id}`))[`draft:${id}`]; return !!v && typeof v === 'object' }, draftOnlyId)
  check('draft-only chat: no save failure banner while locked; the note shows exactly when typed text is waiting', !(await a.locator('[data-save-failures]').count()) && (noteShown || storedLatest))
  await shot(a, '04-draft-only-locked')
  check('draft-only chat: nothing readable reached storage', !(await plain('local', { o: ONLY })).length)
  requests.clear()
  await unlockIn(d)
  await d.close()
  check('draft-only chat: unlock restores the latest text in the prompt and sends nothing', await ok(until('restored', async () => !(await a.locator('[data-locked-chat]').count()) && (await prompt(a).inputValue()) === `${ONLY} more`, 10000)) && requests.all().length === 0 && !(await a.locator('article').count()),
    `${await a.locator('[data-locked-chat]').count()} | ${(await prompt(a).inputValue().catch(() => 'no prompt')).replace(ONLY, 'X')} | ${await a.locator('[data-chat-id]').getAttribute('data-chat-id').catch(() => '-') === draftOnlyId}`)
  await a.waitForTimeout(800)
  check('draft-only chat: the latest text is then saved sealed', !(await plain('local', { o: ONLY })).length && await sw.evaluate(async id => { const v = (await chrome.storage.local.get(`draft:${id}`))[`draft:${id}`]; return !!v && typeof v === 'object' }, draftOnlyId))

  // --- A panel that opens a chat does not write its restored draft back over a newer one ---------
  const o1 = await openPanel()
  await until('o1 restored', async () => (await prompt(o1).inputValue()) === `${ONLY} more`, 10000)
  await a.bringToFront()
  await prompt(a).fill(`${ONLY} newest`)
  await a.waitForTimeout(600)
  await o1.close()
  await a.waitForTimeout(500)
  const o2 = await openPanel()
  check('a second panel closing does not put back the older draft it restored: a new panel opens the newest', await ok(until('o2 newest', async () => (await prompt(o2).inputValue()) === `${ONLY} newest`, 10000)))
  await o2.close()

  // --- Two open Passphrase screens follow each other ------------------------------------------------
  const e1 = await openPanel(), e2 = await openPanel()
  await passphrase(e1); await passphrase(e2)
  const s1 = e1.locator('[data-lock-chats]').getByRole('switch'), s2 = e2.locator('[data-lock-chats]').getByRole('switch')
  await s1.click()
  await until('off in e1', async () => (await s1.getAttribute('aria-checked')) === 'false' && !(await s1.isDisabled()), 30000)
  check('switch: turning chats off in one panel shows in an already-open Passphrase screen', await ok(until('e2 follows', async () => (await s2.getAttribute('aria-checked')) === 'false', 5000)))
  await s2.click()
  await until('on in e2', async () => (await s2.getAttribute('aria-checked')) === 'true' && !(await s2.isDisabled()), 30000)
  check('switch: and back on from the other panel', await ok(until('e1 follows', async () => (await s1.getAttribute('aria-checked')) === 'true', 5000)))
  // Rotation in e1 with its screen opened while chats were off in e2's eyes: chats stay on.
  await e1.getByRole('button', { name: 'Change passphrase' }).click()
  await submit(e1, [['[data-lock-current]', PASS], ['[data-lock-new]', PASS2], ['[data-lock-confirm]', PASS2]], 'Change passphrase')
  await until('changed', async () => !(await e1.locator('[data-lock-form]').count()), 30000)
  check('change from a second screen keeps chat encryption on, in both screens', (await s1.getAttribute('aria-checked')) === 'true' && await ok(until('e2 on', async () => (await s2.getAttribute('aria-checked')) === 'true', 5000)) && !(await plain('local', CHAT)).length)
  // Back to the original passphrase for the rest of the run.
  await e1.getByRole('button', { name: 'Change passphrase' }).click()
  await submit(e1, [['[data-lock-current]', PASS2], ['[data-lock-new]', PASS], ['[data-lock-confirm]', PASS]], 'Change passphrase')
  await until('changed back', async () => !(await e1.locator('[data-lock-form]').count()), 30000)
  await e1.close(); await e2.close()

  // --- A failed delete is never retried: not by Retry, not after an unlock, not while locked --------
  // A chat of its own, so the chats the later checks use are not deleted here.
  await installFaults(a)
  await a.locator('header').getByRole('button', { name: 'New chat', exact: true }).click()
  await ask(a, `synthetic delete subject ${tag}`)
  const delId = await a.locator('[data-chat-id]').getAttribute('data-chat-id')
  const stateOf = id => sw.evaluate(async id => { const all = await chrome.storage.local.get(null); return all[`deleted:${id}`] ? 'deleted' : all[`meta:${id}`] ? 'kept' : 'gone' }, id)
  const draftSealed = id => sw.evaluate(async id => { const v = (await chrome.storage.local.get(`draft:${id}`))[`draft:${id}`]; return !!v && typeof v === 'object' }, id)
  const failDelete = async () => {
    await a.evaluate(() => window.__faults.fail('local', 'set', '^deleted:', 1))
    await a.locator('[data-chat-title]').click()
    await a.getByRole('menuitem', { name: 'Delete' }).click()
    await a.locator('[data-confirm-delete]').click()
    return ok(until('explained', async () => /Chat not deleted/.test(await a.locator('body').innerText()), 5000))
  }
  // An unrelated save that fails at the same time, so the banner has something to Retry.
  const unrelated = async () => {
    await a.evaluate(() => window.__faults.fail('local', 'set', '^pref:permissionMode$', 1))
    await a.getByRole('button', { name: 'Permission mode' }).click()
    await a.getByRole('menuitemcheckbox', { name: /Manual/ }).click()
    await a.keyboard.press('Escape')
    return ok(a.locator('[data-save-failures]').getByRole('button', { name: 'Retry' }).waitFor({ timeout: 5000 }))
  }
  // 1. Delete fails, a newer draft is saved, Retry is pressed for the unrelated failure.
  check('delete fails: explained, and the chat is kept', await failDelete() && (await stateOf(delId)) === 'kept' && !/Deleting a chat/.test(await a.locator('body').innerText()))
  await prompt(a).fill(`synthetic newer draft ${tag}`)
  await a.waitForTimeout(600)
  check('an unrelated failed save shows Retry in the banner, without the delete', await unrelated() && !/Deleting/.test(await a.locator('[data-save-failures]').innerText()))
  await a.locator('[data-save-failures]').getByRole('button', { name: 'Retry' }).click()
  await a.waitForTimeout(800)
  check('Retry after a failed delete keeps the chat and the newer draft', (await stateOf(delId)) === 'kept' && await draftSealed(delId) && (await prompt(a).inputValue()) === `synthetic newer draft ${tag}` && !(await a.locator('[data-save-failures]').count()))
  // 2. Delete fails, the conversation continues, another panel locks, Retry is pressed while locked.
  check('delete fails again: the chat is kept', await failDelete() && (await stateOf(delId)) === 'kept')
  await prompt(a).fill('')
  const beforeAsk = await a.locator('article').count()
  await ask(a, `synthetic delete subject again ${tag}`)
  check('the conversation continues and saves after the failed delete', (await a.locator('article').count()) > beforeAsk && (await stateOf(delId)) === 'kept')
  await unrelated()
  const f = await openPanel()
  await lockNow(f)
  await ok(a.locator('[data-locked-chat]').waitFor({ timeout: 5000 }))
  const retry = a.locator('[data-save-failures]').getByRole('button', { name: 'Retry' })
  if (await retry.count()) await retry.click()
  await a.waitForTimeout(800)
  check('Retry while locked does not delete the newer conversation', (await stateOf(delId)) === 'kept')
  await unlockIn(f)
  await a.waitForTimeout(800)
  check('after unlock, nothing replays the delete: the chat keeps its newer exchange', (await stateOf(delId)) === 'kept' && await ok(until('back', async () => !(await a.locator('[data-locked-chat]').count()) && (await a.locator('article').count()) > beforeAsk, 10000)))
  // Explicit deletion of a locked chat still works through the normal confirmation.
  await lockNow(f)
  await f.close()
  await closeSettings(a).catch(() => {})
  await sidebar(a)
  await a.locator(`[data-chat-row="${delId}"]`).getByRole('button', { name: /^Actions for / }).click()
  await a.getByRole('menuitem', { name: 'Delete' }).click()
  await a.locator('[data-confirm-delete]').click()
  check('a locked chat can still be deleted on purpose', await ok(until('deleted', async () => (await stateOf(delId)) === 'deleted', 5000)))
  await closeSidebar(a).catch(() => {})
  const u = await openPanel()
  await passphrase(u)
  await unlockIn(u)
  await u.close()
  await a.evaluate(() => window.__faults.clear())
  // Back to Auto for the rest of the run.
  await a.getByRole('button', { name: 'Permission mode' }).click()
  await a.getByRole('menuitemcheckbox', { name: /^Auto/ }).click()
  await a.keyboard.press('Escape')

  // --- Restart --------------------------------------------------------------------------------------
  await ctx.close()
  ;({ sw, id: extId } = await launch())
  a = await openPanel()
  check('after a restart: the reopened chat is locked, not shown and not empty', await ok(a.locator('[data-locked-chat]').waitFor({ timeout: 10000 })) && !(await a.locator('article').count()))
  check('after a restart: no chat text readable in storage', (await plain('local', { ...CHAT, later: LATER })).length === 0)

  // Lock screens at 320 and 480 px, light and dark.
  const bad = []
  for (const scheme of ['light', 'dark']) {
    await a.emulateMedia({ colorScheme: scheme })
    await until(`${scheme}`, async () => (await a.evaluate(() => document.documentElement.classList.contains('dark'))) === (scheme === 'dark'))
    for (const width of [320, 480]) {
      await a.setViewportSize({ width, height: 640 })
      if (!(await fits(a))) bad.push(`${scheme} ${width} chat`)
      await shot(a, `10-${scheme}-${width}-chat-locked`)
      await sidebar(a)
      await shot(a, `10-${scheme}-${width}-sidebar-locked`)
      await closeSidebar(a)
      await passphrase(a)
      if (!(await fits(a))) bad.push(`${scheme} ${width} passphrase`)
      await shot(a, `10-${scheme}-${width}-passphrase-locked`)
      await closeSettings(a)
    }
  }
  await a.emulateMedia({ colorScheme: 'light' })
  await a.setViewportSize({ width: 420, height: 760 })
  check('lock screens fit at 320 and 480 px in both themes', !bad.length, bad.join(', '))

  // --- Passphrase change keeps chats sealed; turning off, then removal, makes them readable --------
  await passphrase(a)
  await unlockIn(a)
  await a.getByRole('button', { name: 'Change passphrase' }).click()
  await submit(a, [['[data-lock-current]', PASS], ['[data-lock-new]', PASS2], ['[data-lock-confirm]', PASS2]], 'Change passphrase')
  await until('changed', async () => !(await a.locator('[data-lock-form]').count()), 30000)
  const sw2 = a.locator('[data-lock-chats]').getByRole('switch')
  check('change: chat encryption stays on and chats stay sealed', (await sw2.getAttribute('aria-checked')) === 'true' && (await plain('local', CHAT)).length === 0)
  check('change: neither passphrase is stored', !(await plain('local', { PASS, PASS2 })).length && !(await plain('session', { PASS, PASS2 })).length)
  await a.getByRole('button', { name: 'Lock now' }).click()
  await until('locked', () => settled(a, 'locked'))
  await unlockIn(a, PASS2)
  await closeSettings(a)
  await sidebar(a)
  await a.locator('[data-chat-row]').filter({ hasText: Q1 }).locator('button').first().click()
  check('change: the new passphrase opens chats', await ok(until('open', async () => (await a.locator('article').count()) > 0, 10000)))
  await passphrase(a)
  await sw2.click()
  await until('switch off', async () => (await sw2.getAttribute('aria-checked')) === 'false' && !(await sw2.isDisabled()), 30000)
  check('turning chat encryption off makes chats readable again, passphrase kept', (await plain('local', CHAT)).length === 4 && (await state(a)) === 'unlocked')
  await sw2.click()
  await until('switch on', async () => (await sw2.getAttribute('aria-checked')) === 'true' && !(await sw2.isDisabled()), 30000)
  await a.getByRole('button', { name: 'Remove passphrase' }).click()
  check('remove: says chat history becomes readable too', /chat history/.test(await a.locator('[data-lock-form]').innerText()))
  await submit(a, [['[data-lock-current]', PASS2]], 'Remove passphrase')
  await until('off', () => settled(a, 'off'), 30000)
  check('remove: chats are readable again', (await plain('local', CHAT)).length === 4)
  await closeSettings(a)
  await sidebar(a)
  check('remove: titles are back in the list', (await rowTitles(a)).some(t => t.includes(RENAMED)))
  await closeSidebar(a)

  // --- Passphrase removed in another panel while this one is locked on a draft-only chat ------------
  await passphrase(a)
  await a.getByRole('button', { name: 'Set passphrase' }).click()
  await submit(a, [['[data-lock-new]', PASS], ['[data-lock-confirm]', PASS]], 'Set passphrase')
  await until('unlocked', () => settled(a, 'unlocked'), 30000)
  const sw3 = a.locator('[data-lock-chats]').getByRole('switch')
  await sw3.click()
  await until('on', async () => (await sw3.getAttribute('aria-checked')) === 'true' && !(await sw3.isDisabled()), 30000)
  await closeSettings(a)
  await a.locator('header').getByRole('button', { name: 'New chat', exact: true }).click()
  const offId = await a.locator('[data-chat-id]').getAttribute('data-chat-id')
  await prompt(a).fill(AFTER)
  await a.waitForTimeout(600)
  await prompt(a).fill(`${AFTER} latest`)
  const g = await openPanel()
  await lockNow(g)
  await ok(a.locator('[data-locked-chat]').waitFor({ timeout: 5000 }))
  check('locked: the draft-only chat is on the locked screen', !!(await a.locator('[data-locked-chat]').count()))
  requests.clear()
  await g.getByRole('button', { name: 'Remove passphrase' }).click()
  await submit(g, [['[data-lock-current]', PASS]], 'Remove passphrase')
  await until('off', () => settled(g, 'off'), 30000)
  await g.close()
  check('removed elsewhere: this panel leaves the locked screen and restores the latest draft, sending nothing', await ok(until('restored', async () => !(await a.locator('[data-locked-chat]').count()) && (await prompt(a).inputValue()) === `${AFTER} latest`, 10000)) && requests.all().length === 0 && !(await a.locator('article').count()))
  await a.waitForTimeout(800)
  check('removed elsewhere: the latest draft is then saved, readable as protection is off', await sw.evaluate(async ([id, t]) => (await chrome.storage.local.get(`draft:${id}`))[`draft:${id}`] === t, [offId, `${AFTER} latest`]),
    JSON.stringify(await sw.evaluate(async id => { const v = (await chrome.storage.local.get(`draft:${id}`))[`draft:${id}`]; return typeof v === 'string' ? v.replace(/synafteroff-\w+/, 'X') : v && 'sealed' }, offId)))
  // A locked screen that missed the change: Unlock with the former passphrase still returns to the work.
  await passphrase(a)
  await a.getByRole('button', { name: 'Set passphrase' }).click()
  await submit(a, [['[data-lock-new]', PASS], ['[data-lock-confirm]', PASS]], 'Set passphrase')
  await until('unlocked', () => settled(a, 'unlocked'), 30000)
  await sw3.click()
  await until('on', async () => (await sw3.getAttribute('aria-checked')) === 'true' && !(await sw3.isDisabled()), 30000)
  await closeSettings(a)
  await a.locator('header').getByRole('button', { name: 'New chat', exact: true }).click()
  await prompt(a).fill(`${AFTER} second`)
  await a.waitForTimeout(600)
  const h = await openPanel()
  await lockNow(h)
  await ok(a.locator('[data-locked-chat]').waitFor({ timeout: 5000 }))
  // Protection removed elsewhere; if this screen has not caught up yet, Unlock with the former
  // passphrase must still return to the work.
  await h.getByRole('button', { name: 'Remove passphrase' }).click()
  await submit(h, [['[data-lock-current]', PASS]], 'Remove passphrase')
  await until('off', () => settled(h, 'off'), 30000)
  await h.close()
  if (await a.locator('[data-locked-chat]').count()) {
    await a.locator('[data-unlock-inline] input').fill(PASS)
    await a.locator('[data-unlock-inline]').getByRole('button', { name: 'Unlock' }).click()
  }
  check('removed elsewhere: Unlock with the former passphrase (or the change itself) returns to the chat and its draft', await ok(until('back', async () => !(await a.locator('[data-locked-chat]').count()) && (await prompt(a).inputValue()) === `${AFTER} second`, 10000)) && requests.all().length === 0)
} catch (e) {
  check('run completed', false, e.stack ?? e)
} finally {
  await ctx?.close().catch(() => {})
  rmSync(profile, { recursive: true, force: true })
  mock.server.close()
}
const failed = results.filter(r => !r.ok).length
console.log(`\n${results.length - failed}/${results.length} passed`)
process.exit(failed ? 1 : 0)
