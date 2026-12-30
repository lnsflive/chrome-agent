// Optional chat-history encryption over the real modules and an in-memory chrome.storage: what is
// sealed, what stays readable, locked behaviour, conversion both ways, races, interruption,
// restart, change and removal. Every text is a synthetic marker.
import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { installFakeChrome } from './fake-chrome.ts'
import { panel } from './panels.ts'

let fake: ReturnType<typeof installFakeChrome>
beforeEach(() => { fake = installFakeChrome() })
const FAST = 1000
const msg = (id: string, role: 'user' | 'assistant', text: string) => ({ id, role, parts: [{ type: 'text', text }] }) as never
const localText = () => JSON.stringify(fake.stores.local)
const plaintext = (...m: string[]) => m.filter(x => localText().includes(x))
const restart = async () => { fake.stores.session = {}; return panel() }

// A history with every kind of chat record: two revisions of one chat (an older one left as base),
// an automatic title, a renamed title, a draft, a branch with its own draft, a pinned chat.
async function history() {
  const p = await panel()
  await p.history.saveChat('c1', [msg('m1', 'user', 'synthetic-first-question')])
  await p.history.saveChat('c1', [msg('m1', 'user', 'synthetic-first-question'), msg('m2', 'assistant', 'synthetic-first-answer')])
  await p.history.saveChat('c2', [msg('m3', 'user', 'synthetic-second-question')])
  await p.history.renameChat('c2', 'synthetic-renamed-title')
  await p.history.saveDraft('c1', 'synthetic-draft-text')
  await p.history.pinChat('c2', true)
  const b = await p.history.branchChat([msg('m1', 'user', 'synthetic-first-question')], 'synthetic-branch-from', undefined, 'synthetic-branch-draft')
  return { p, b }
}
const ALL = ['synthetic-first-question', 'synthetic-first-answer', 'synthetic-second-question', 'synthetic-renamed-title', 'synthetic-draft-text', 'synthetic-branch-from', 'synthetic-branch-draft']

async function protectChats(p: Awaited<ReturnType<typeof panel>>) {
  const to = await p.lock.createConfig('synthetic pass', 0, FAST)
  await p.protect.convert(null, to)
  await p.protect.setChatEncryption(to.unlocked, true)
  return to
}

test('off by default: setting a passphrase leaves chats readable', async () => {
  const { p } = await history()
  const to = await p.lock.createConfig('synthetic pass', 0, FAST)
  await p.protect.convert(null, to)
  assert.ok(!to.config.chats)
  assert.equal(plaintext(...ALL).length, ALL.length, 'chats stay as they were')
})

test('enabling: every revision, automatic and renamed title, draft and branch is sealed; nothing readable remains', async () => {
  const { p, b } = await history()
  await protectChats(p)
  assert.deepEqual(plaintext(...ALL), [], 'no chat text is readable in local storage')
  // Still listed and opened while unlocked, with their titles.
  const list = await p.history.listChats()
  assert.deepEqual(list.map(c => c.title).sort(), ['Branch · synthetic-branch-from', 'synthetic-first-question', 'synthetic-renamed-title'].sort())
  assert.ok(list.find(c => c.id === 'c2')?.pinned, 'pins kept')
  assert.equal((await p.history.loadChat('c1')).length, 2)
  assert.equal(await p.history.loadDraft('c1'), 'synthetic-draft-text')
  assert.equal(await p.history.loadDraft(b), 'synthetic-branch-draft')
  // New writes are sealed too.
  await p.history.saveChat('c3', [msg('m9', 'user', 'synthetic-new-after')])
  await p.history.renameChat('c3', 'synthetic-new-title')
  await p.history.saveDraft('c3', 'synthetic-new-draft')
  assert.deepEqual(plaintext('synthetic-new-after', 'synthetic-new-title', 'synthetic-new-draft'), [])
  // The pointer keeps what listing needs readable.
  const m = fake.stores.local!['meta:c1'] as Record<string, unknown>
  assert.ok(typeof m.rev === 'string' && typeof m.updatedAt === 'number' && m.title === undefined && p.lock.isSealed(m.t))
})

test('locked: listed as Locked chat, never opened, exported or overwritten; drafts are not erased', async () => {
  const { p } = await history()
  await protectChats(p)
  await p.unlock.lockNow()
  const q = await panel()
  const list = await q.history.listChats()
  assert.ok(list.length === 3 && list.every(c => c.locked && c.title === 'Locked chat'), JSON.stringify(list))
  await assert.rejects(q.history.loadChat('c1'), /protected by your passphrase/)
  await assert.rejects(q.history.loadDraft('c1'), /protected by your passphrase/)
  const before = structuredClone(fake.stores.local)
  await assert.rejects(q.history.saveChat('c1', [msg('x', 'user', 'synthetic-overwrite')]), /protected by your passphrase/)
  await assert.rejects(q.history.saveDraft('c1', ''), /protected by your passphrase/, 'an empty prompt cannot erase the draft')
  await assert.rejects(q.history.renameChat('c1', 'x'), /protected by your passphrase/)
  await assert.rejects(q.history.branchChat([msg('x', 'user', 'y')], 'z'), /protected by your passphrase/)
  assert.deepEqual(fake.stores.local, before, 'nothing changed while locked')
  // Deleting still works: it needs no content.
  await q.history.deleteChat('c2')
  assert.ok(!(await q.history.listChats()).some(c => c.id === 'c2'))
  await q.unlock.unlock('synthetic pass')
  assert.equal((await q.history.loadChat('c1')).length, 2, 'unlocked: back as it was')
  assert.equal(await q.history.loadDraft('c1'), 'synthetic-draft-text')
})

test('a reply finishing while locked is kept in memory (save refused) and saves sealed after unlock', async () => {
  const { p } = await history()
  await protectChats(p)
  const messages = [msg('m1', 'user', 'synthetic-first-question'), msg('m2', 'assistant', 'synthetic-first-answer'), msg('m5', 'assistant', 'synthetic-streamed-reply')]
  await p.unlock.lockNow()
  const ok = await p.saves.track('chat:c1', { kind: 'chat', label: 'Chat', chatId: 'c1' }, () => p.history.saveChat('c1', messages))
  assert.equal(ok, false)
  assert.ok(p.saves.failures.has('chat:c1'), 'listed as not saved, with Retry')
  assert.deepEqual(plaintext('synthetic-streamed-reply'), [])
  await p.unlock.unlock('synthetic pass')
  await p.saves.failures.get('chat:c1')!.retry()
  assert.ok(!p.saves.failures.has('chat:c1'))
  assert.equal((await p.history.loadChat('c1')).length, 3)
  assert.deepEqual(plaintext('synthetic-streamed-reply'), [])
})

test('two panels: a chat saved in another window during enabling ends sealed, and both revisions survive', async () => {
  const { p } = await history()
  const q = await panel()
  await q.history.loadChat('c1')
  const to = await p.lock.createConfig('synthetic pass', 0, FAST)
  await p.protect.convert(null, to)
  // Pause the chats switch on its obsolete-copy removal (after reading, before switching).
  fake.stores.local!['chat:gone:1'] = { messages: [] }; fake.stores.local!['deleted:gone'] = 1
  const gate = fake.hold('local', 'remove', /^chat:gone/)
  const enabling = p.protect.setChatEncryption(to.unlocked, true)
  await gate.reached
  const saving = q.history.saveChat('c1', [msg('m1', 'user', 'synthetic-first-question'), msg('m7', 'user', 'synthetic-raced-message')])
  await new Promise(r => setTimeout(r, 20))
  gate.open()
  await enabling
  await saving
  assert.deepEqual(plaintext(...ALL, 'synthetic-raced-message'), [])
  const r = await panel()
  assert.equal((await r.history.loadChat('c1')).at(-1)?.parts[0].text, 'synthetic-raced-message')
})

test('an interrupted enable changes nothing; after a restart it completes', async () => {
  const { p } = await history()
  const to = await p.lock.createConfig('synthetic pass', 0, FAST)
  await p.protect.convert(null, to)
  const before = structuredClone(fake.stores.local)
  fake.fail('local', 'set', /^lock:config$/, 1, 'QUOTA_BYTES quota exceeded')
  await assert.rejects(p.protect.setChatEncryption(to.unlocked, true))
  assert.deepEqual(fake.stores.local, before, 'not switched, chats as they were')
  const q = await restart()
  const { config } = await q.protect.readConfig()
  const u = await q.lock.unlockWith('synthetic pass', config!)
  await q.protect.setChatEncryption(u, true)
  assert.deepEqual(plaintext(...ALL), [])
})

test('changing the passphrase re-seals chats; removing it, or turning chats off, makes them readable again', async () => {
  const { p } = await history()
  const first = await protectChats(p)
  const { config } = await p.protect.readConfig()
  const second = await p.lock.createConfig('synthetic pass two', config!.version, FAST)
  second.config.chats = true
  await p.protect.convert(first.unlocked, second)
  assert.deepEqual(plaintext(...ALL), [])
  assert.equal(((fake.stores.local!['meta:c1'] as { t: { k: number } }).t).k, 2)
  assert.equal((await p.history.loadChat('c1')).length, 2)
  // Chats off, passphrase kept.
  await p.protect.setChatEncryption(second.unlocked, false)
  assert.equal(plaintext(...ALL).length, ALL.length)
  assert.equal((fake.stores.local!['meta:c1'] as { title: string }).title, 'synthetic-first-question')
  // On again, then remove the passphrase entirely.
  await p.protect.setChatEncryption(second.unlocked, true)
  await p.protect.convert(second.unlocked, null)
  assert.equal(plaintext(...ALL).length, ALL.length)
  assert.equal((await p.history.loadChat('c1')).length, 2)
  assert.equal(await p.history.loadDraft('c1'), 'synthetic-draft-text')
})

test('a restart locks history; the passphrase opens it again', async () => {
  const { p } = await history()
  await protectChats(p)
  const q = await restart()
  await assert.rejects(q.history.loadChat('c1'), /protected by your passphrase/)
  await q.unlock.unlock('synthetic pass')
  assert.equal((await q.history.loadChat('c1')).length, 2)
})

test('a conflicting revision from another window is resolved into its own sealed chat', async () => {
  const { p } = await history()
  await protectChats(p)
  const a = await panel(), b = await panel()
  await a.history.loadChat('c2'); await b.history.loadChat('c2')
  await a.history.saveChat('c2', [msg('m3', 'user', 'synthetic-second-question'), msg('a1', 'assistant', 'synthetic-from-a')])
  await b.history.saveChat('c2', [msg('m3', 'user', 'synthetic-second-question'), msg('b1', 'assistant', 'synthetic-from-b')])
  await a.history.listChats(); await a.history.settled()
  const list = await a.history.listChats()
  assert.ok(list.some(c => / · from another window$/.test(c.title)), JSON.stringify(list.map(c => c.title)))
  assert.deepEqual(plaintext('synthetic-from-a', 'synthetic-from-b', 'synthetic-renamed-title'), [])
})

// --- Coordination across every chat writer (review reproductions) -------------------------------
const settle = () => new Promise(r => setTimeout(r, 30))

test('initial passphrase with chats off: a newer draft from another panel during the switch is kept, and plain chats are not rewritten', async () => {
  const p = await panel(), q = await panel()
  await p.history.saveChat('c1', [msg('m1', 'user', 'synthetic-q')])
  await p.history.saveDraft('c1', 'synthetic-old-draft')
  const chatBefore = structuredClone(fake.stores.local!['chat:c1:' + (fake.stores.local!['meta:c1'] as { rev: string }).rev])
  // Hold the conversion's switch (the set that writes lock:config).
  const gate = fake.hold('local', 'set', /^lock:config$/)
  const converting = p.protect.convert(null, await p.lock.createConfig('synthetic pass', 0, FAST))
  await gate.reached
  const newer = q.history.saveDraft('c1', 'synthetic-new-draft')
  await settle()
  gate.open()
  await converting
  await newer
  assert.equal(fake.stores.local!['draft:c1'], 'synthetic-new-draft', 'the newer draft wins')
  const switchSet = fake.calls.find(c => c.op === 'set' && c.keys.includes('lock:config'))!
  assert.deepEqual(switchSet.keys.filter(k => /^(chat|meta|title|draft):/.test(k)), [], 'the switch wrote no chat record')
  const rev = (fake.stores.local!['meta:c1'] as { rev: string }).rev
  assert.deepEqual(fake.stores.local!['chat:c1:' + rev], chatBefore, 'the chat is as it was')
  const r = await restart()
  assert.equal(await r.history.loadDraft('c1'), 'synthetic-new-draft', 'after a restart too')
})

test('background conflict resolution never lands plain after chat encryption is turned on elsewhere', async () => {
  const setup = await panel(), p0 = setup
  const to = await setup.lock.createConfig('synthetic pass', 0, FAST)
  await setup.protect.convert(null, to)
  // Two panels write on top of the same revision: a conflicting sibling for the sweep to branch.
  const a = await panel(), b = await panel()
  await a.history.saveChat('c1', [msg('m1', 'user', 'synthetic-base')])
  await b.history.loadChat('c1')
  await a.history.saveChat('c1', [msg('m1', 'user', 'synthetic-base'), msg('a1', 'assistant', 'synthetic-sibling-a')])
  await b.history.saveChat('c1', [msg('m1', 'user', 'synthetic-base'), msg('b1', 'assistant', 'synthetic-sibling-b')])
  // Hold the sweep's branch write, then turn chat encryption on from another panel.
  const gate = fake.hold('local', 'set', /^meta:c1-/)
  const sweeper = await panel()
  await sweeper.history.listChats()
  const sweepReached = await Promise.race([gate.reached.then(() => true), settle().then(() => false)])
  const c = await panel()
  const { config } = await c.protect.readConfig()
  const u = await c.lock.unlockWith('synthetic pass', config!)
  const enabling = c.protect.setChatEncryption(u, true)
  await settle()
  gate.open()
  await sweeper.history.settled()
  await enabling
  await sweeper.history.listChats(); await sweeper.history.settled()
  assert.ok(sweepReached, 'the sweep reached its branch write before encryption was turned on')
  // Every chat record written once chat encryption was on was sealed: none landed plain and was
  // only repaired later (the guarantee, not the conversion's own after-sweep).
  const writes = fake.calls.filter(c => c.op === 'set' && (c as { done?: boolean }).done && c.items) as Array<{ items: Record<string, unknown> }>
  const on = writes.findIndex(w => (w.items['lock:config'] as { chats?: boolean } | undefined)?.chats)
  const plainAfter = writes.slice(on + 1).flatMap(w => Object.entries(w.items))
    .filter(([k, v]) => /^(chat|title|draft):/.test(k) ? !p0.lock.isSealed(v) : /^meta:/.test(k) && (v as { title?: unknown }).title !== undefined)
  assert.ok(on >= 0)
  assert.deepEqual(plainAfter.map(([k]) => k.split(':')[0]), [], 'no chat record written plain after the switch')
  assert.deepEqual(plaintext('synthetic-sibling-a', 'synthetic-sibling-b', 'synthetic-base', 'from another window'), [], 'nothing of the branch is readable')
  // Locked: the branch is listed as Locked chat, its title hidden.
  await c.unlock.lockNow()
  const list = await (await panel()).history.listChats()
  assert.ok(list.length >= 2 && list.every(x => x.locked && x.title === 'Locked chat'), JSON.stringify(list.map(x => x.title)))
})

test('a draft write started before protection cannot land plain after chat encryption is on; locked reads refuse it', async () => {
  const p = await panel(), q = await panel()
  await p.history.saveChat('c1', [msg('m1', 'user', 'synthetic-q')])
  const gate = fake.hold('local', 'set', /^draft:c1$/)
  const drafting = p.history.saveDraft('c1', 'synthetic-early-draft')
  await gate.reached
  // While the draft write is held, another panel sets a passphrase and turns chats on. Both wait
  // for the draft, which holds the lock shared, so they cannot switch under it.
  const to = await q.lock.createConfig('synthetic pass', 0, FAST)
  const protecting = q.protect.convert(null, to).then(() => q.protect.setChatEncryption(to.unlocked, true))
  await settle()
  assert.equal((await q.protect.readConfig()).config, null, 'no switch while a chat write is in flight')
  gate.open()
  await drafting
  await protecting
  assert.deepEqual(plaintext('synthetic-early-draft', 'synthetic-q'), [], 'the draft ends sealed')
  const writes = fake.calls.filter(c => c.op === 'set' && (c as { done?: boolean }).done && c.items) as Array<{ items: Record<string, unknown> }>
  const on = writes.findIndex(w => (w.items['lock:config'] as { chats?: boolean } | undefined)?.chats)
  assert.ok(on >= 0 && !writes.slice(on + 1).some(w => typeof w.items['draft:c1'] === 'string'), 'no plain draft written after chats were sealed')
  const first = writes.findIndex(w => 'lock:config' in w.items)
  assert.ok(writes.findIndex(w => w.items['draft:c1'] === 'synthetic-early-draft') < first, 'the held draft landed before any switch')
  await q.unlock.lockNow()
  const r = await restart()
  await assert.rejects(r.history.loadDraft('c1'), /protected by your passphrase/, 'locked: not returned')
  await r.unlock.unlock('synthetic pass')
  assert.equal(await r.history.loadDraft('c1'), 'synthetic-early-draft', 'unlocked: the draft is there')
})

test('locked history refuses a plaintext record it did not expect, keeps it, and seals it after unlock', async () => {
  const { p } = await history()
  await protectChats(p)
  // A record left plain (an older build, a stray write): pointer title, renamed title, draft.
  fake.stores.local!['draft:c1'] = 'synthetic-stray-draft'
  fake.stores.local!['title:c2'] = 'synthetic-stray-title'
  await p.unlock.lockNow()
  const q = await panel()
  await assert.rejects(q.history.loadDraft('c1'), /protected by your passphrase/)
  const list = await q.history.listChats(); await q.history.settled()
  assert.ok(list.every(c => c.locked && c.title === 'Locked chat'), 'no stray title shown')
  assert.equal(fake.stores.local!['draft:c1'], 'synthetic-stray-draft', 'kept as it is while locked')
  assert.equal(fake.stores.local!['title:c2'], 'synthetic-stray-title')
  await q.unlock.unlock('synthetic pass')
  assert.equal(await q.history.loadDraft('c1'), 'synthetic-stray-draft', 'unlocked: readable, nothing discarded')
  await q.history.listChats(); await q.history.settled()
  assert.deepEqual(plaintext('synthetic-stray-draft', 'synthetic-stray-title'), [], 'and sealed in place')
  assert.ok((await q.history.listChats()).some(c => c.title === 'synthetic-stray-title'))
})

test('a conversion waits at most its bound for a stalled chat write, then refuses unchanged', async () => {
  const p = await panel(), q = await panel()
  await p.history.saveChat('c1', [msg('m1', 'user', 'synthetic-q')])
  const gate = fake.hold('local', 'set', /^draft:c1$/)
  const drafting = p.history.saveDraft('c1', 'synthetic-stalled')
  await gate.reached
  const before = structuredClone(fake.stores.local)
  const to = await q.lock.createConfig('synthetic pass', 0, FAST)
  await assert.rejects(q.protect.convert(null, to, 50), /Try again in a moment/)
  assert.deepEqual(fake.stores.local, before, 'nothing changed')
  gate.open(); await drafting
  await q.protect.convert(null, to)
  assert.ok((await q.protect.readConfig()).config, 'retried once the write landed')
})

// --- Stale rotation, interrupted disabling (final review) ----------------------------------------

test('a passphrase change begun with chats off keeps chat encryption turned on elsewhere meanwhile', async () => {
  const { p } = await history()
  const first = await p.lock.createConfig('synthetic pass', 0, FAST)
  await p.protect.convert(null, first)
  // Panel A begins a change (its new config says chats off); it waits on the lock held by B's switch.
  const b = await panel()
  const { config } = await b.protect.readConfig()
  const ub = await b.lock.unlockWith('synthetic pass', config!)
  const gate = fake.hold('local', 'set', /^lock:config$/)
  const enabling = b.protect.setChatEncryption(ub, true)
  await gate.reached
  const second = await p.lock.createConfig('synthetic pass two', config!.version, FAST)
  assert.ok(!second.config.chats, 'the change was prepared with chats off')
  const changing = p.protect.convert(first.unlocked, second)
  await settle()
  gate.open()
  await enabling
  await changing
  const after = (await p.protect.readConfig()).config!
  assert.ok(after.chats && after.version === second.config.version, 'chat encryption kept through the change')
  assert.deepEqual(plaintext(...ALL), [], 'the draft and every chat stay sealed')
  const r = await restart()
  await assert.rejects(r.history.loadDraft('c1'), /protected by your passphrase/)
  await r.unlock.unlock('synthetic pass two')
  assert.equal(await r.history.loadDraft('c1'), 'synthetic-draft-text')
})

test('turning chat encryption off: the switch alone leaves every record readable, even if the session write then fails', async () => {
  const { p } = await history()
  const to = await protectChats(p)
  fake.fail('session', 'set', /^lock:unlocked$/, 1)
  // Same key: this window's existing unlock still holds, so the change simply succeeds.
  await p.protect.setChatEncryption(to.unlocked, false)
  assert.equal(p.unlock.lockState.value === 'locked', false)
  const switchSet = fake.calls.filter(c => c.op === 'set' && c.keys.includes('lock:config')).at(-1) as { items: Record<string, unknown> }
  const sealedInSwitch = Object.entries(switchSet.items).filter(([k, v]) => /^(chat|title|draft):/.test(k) && p.lock.isSealed(v))
  assert.deepEqual(sealedInSwitch, [], 'the switch wrote nothing sealed')
  // Every chat record is plain now, whatever happened after the switch.
  assert.equal(plaintext(...ALL).length, ALL.length)
  const sealedLeft = Object.entries(fake.stores.local!).filter(([k, v]) => /^(chat|title|draft):/.test(k) && p.lock.isSealed(v))
  assert.deepEqual(sealedLeft.map(([k]) => k.split(':')[0]), [], 'no chat record left sealed')
  const r = await restart()
  assert.equal(await r.history.loadDraft('c1'), 'synthetic-draft-text', 'after a restart, locked or not, the draft reads')
  assert.equal((await r.history.loadChat('c1')).length, 2)
})

test('turning chat encryption off with the conversion stopped right after its switch still leaves every record in its form', async () => {
  const { p } = await history()
  const to = await protectChats(p)
  // Fail every read after the switch: the sweep cannot run, so only the switch counts.
  let switched = false
  const realSet = chrome.storage.local.set.bind(chrome.storage.local)
  ;(chrome.storage.local as { set: unknown }).set = async (items: Record<string, unknown>) => { await realSet(items); if ('lock:config' in items) switched = true }
  const realGet = chrome.storage.local.get.bind(chrome.storage.local)
  ;(chrome.storage.local as { get: unknown }).get = async (k: unknown) => { if (switched) throw new Error('browser closed'); return realGet(k as never) }
  await assert.rejects(p.protect.setChatEncryption(to.unlocked, false))
  ;(chrome.storage.local as { get: unknown }).get = realGet
  assert.equal(plaintext(...ALL).length, ALL.length, 'every chat record is plain from the switch alone')
})

// --- Unlock replays only lock-deferred saves; session failure messages (final lifecycle review) ---

test('unlock replays only saves deferred by the lock, never an ordinary failure', async () => {
  const { p } = await history()
  await protectChats(p)
  // An ordinary failed save (storage error), and a save deferred by the lock.
  fake.fail('local', 'set', /^title:c2$/, 1)
  await p.saves.track('rename:c2', { kind: 'chats', label: 'Rename' }, () => p.history.renameChat('c2', 'synthetic-failed-rename'))
  assert.ok(p.saves.failures.has('rename:c2') && !p.saves.failures.get('rename:c2')!.locked)
  await p.unlock.lockNow()
  await p.saves.track('draft:c2', { kind: 'draft', label: 'Draft', chatId: 'c2' }, () => p.history.saveDraft('c2', 'synthetic-deferred'))
  assert.ok(p.saves.failures.get('draft:c2')?.locked)
  await p.unlock.unlock('synthetic pass')
  await p.saves.retryUnsaved()
  assert.equal(await p.history.loadDraft('c2'), 'synthetic-deferred', 'the deferred save was written')
  assert.ok(p.saves.failures.has('rename:c2'), 'the ordinary failure still waits for Retry')
  assert.ok(!(await p.history.listChats()).some(c => c.title === 'synthetic-failed-rename'))
})

test('a delete whose tombstone write fails removes nothing', async () => {
  const { p } = await history()
  await protectChats(p)
  const before = structuredClone(fake.stores.local)
  fake.fail('local', 'set', /^deleted:c1$/, 1)
  await assert.rejects(p.history.deleteChat('c1'))
  assert.deepEqual(fake.stores.local, before, 'the chat, its revisions and draft are untouched')
  // Locked: deleting explicitly still works, and needs no key.
  await p.unlock.lockNow()
  await p.history.deleteChat('c1')
  assert.ok(!(await p.history.listChats()).some(c => c.id === 'c1'))
})

test('a failed session write after a conversion reports the state that actually resulted', async () => {
  const { p } = await history()
  const to = await p.lock.createConfig('synthetic pass', 0, FAST)
  await p.protect.convert(null, to)
  // Turning chats on: the session write fails, but this window's unlock is still valid (same key),
  // so it is reported as the success it is.
  fake.fail('session', 'set', /^lock:unlocked$/, 1)
  await p.protect.setChatEncryption(to.unlocked, true)
  assert.equal((await p.unlock.refreshLock()).unlocked?.version, to.config.version, 'and it is')
  // A change to a new key with the session write failing: this window is really locked.
  const { config } = await p.protect.readConfig()
  const next = await p.lock.createConfig('synthetic pass two', config!.version, FAST)
  fake.fail('session', 'set', /^lock:unlocked$/, 1)
  await assert.rejects(p.protect.convert(to.unlocked, next), /could not stay unlocked/)
  assert.equal(p.unlock.lockState.value, 'locked')
  // Removal where clearing the old unlock fails: protection is off, the message says so.
  await p.unlock.unlock('synthetic pass two')
  const { config: c2 } = await p.protect.readConfig()
  const u2 = await p.lock.unlockWith('synthetic pass two', c2!)
  fake.fail('session', 'remove', /^lock:unlocked$/, 1)
  await assert.rejects(p.protect.convert(u2, null), /Protection was removed/)
  assert.equal((await p.protect.readConfig()).config, null)
  assert.equal(plaintext(...ALL).length, ALL.length, 'chats are readable')
})

test('once the tombstone is written the delete succeeds, even if finding or removing its keys fails', async () => {
  const { p } = await history()
  await protectChats(p)
  // Key enumeration fails after the tombstone write.
  fake.fail('local', 'get', /^\*$/, 1)
  await p.history.deleteChat('c1')
  assert.ok(fake.stores.local!['deleted:c1'], 'the tombstone is written')
  assert.ok(!(await p.history.listChats()).some(c => c.id === 'c1'), 'the chat is deleted')
  assert.deepEqual(await p.history.loadChat('c1'), [], 'and reads as deleted')
  // Removing the keys fails instead.
  fake.fail('local', 'remove', /^(chat|meta|title|draft|pin):c2/, 1)
  await p.history.deleteChat('c2')
  assert.ok(!(await p.history.listChats()).some(c => c.id === 'c2'))
  // The listing's sweep removes what was left.
  await p.history.listChats(); await p.history.settled()
  assert.deepEqual(Object.keys(fake.stores.local!).filter(k => /^(chat|meta|title|draft|pin):c[12](:|$)/.test(k)), [], 'leftovers swept')
})
