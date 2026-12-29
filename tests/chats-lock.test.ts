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
