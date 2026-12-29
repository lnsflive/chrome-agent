// Storage layout, migration and concurrency, over the real modules and an in-memory chrome.storage.
// Each test builds fresh panels; overlapping writes are ordered with gates, never with timing.
import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { installFakeChrome } from './fake-chrome.ts'
import { panel } from './panels.ts'

type Fake = ReturnType<typeof installFakeChrome>
let fake: Fake
beforeEach(() => { fake = installFakeChrome() })

const msg = (role: 'user' | 'assistant', text: string, id = `${role}-${text}`) => ({ id, role, parts: [{ type: 'text', text }] }) as never
const convo = (...texts: string[]) => texts.map((t, i) => msg(i % 2 ? 'assistant' : 'user', t))
const texts = (messages: Array<{ parts: Array<{ text?: string }> }>) => messages.map(m => m.parts[0]!.text)

// --- Two panels writing the same chat -------------------------------------------------------------

test('two panels that read the same revision and both save keep both conversations', async () => {
  const a = await panel(), b = await panel()
  await a.history.saveChat('c1', convo('Plan the trip', 'Sure'))
  // Both panels have the chat open on the same revision.
  assert.deepEqual(texts(await a.history.loadChat('c1')), ['Plan the trip', 'Sure'])
  assert.deepEqual(texts(await b.history.loadChat('c1')), ['Plan the trip', 'Sure'])
  // Each continues it differently; neither has seen the other's write.
  await a.history.saveChat('c1', convo('Plan the trip', 'Sure', 'Lisbon?', 'Yes'))
  await b.history.saveChat('c1', convo('Plan the trip', 'Sure', 'Porto?', 'Also yes'))
  // The listing resolves the conflict: one stays the chat, the other becomes its own chat.
  await a.history.listChats(); await a.history.settled()
  const list = await a.history.listChats(); await a.history.settled()
  const kept = await a.history.loadChat('c1')
  const branch = list.find(c => c.title.endsWith('· from another window'))
  assert.ok(branch, `a branch from another window is listed: ${JSON.stringify(list.map(c => c.title))}`)
  const other = await a.history.loadChat(branch!.id)
  const both = [texts(kept).at(2), texts(other).at(2)].sort()
  assert.deepEqual(both, ['Lisbon?', 'Porto?'], 'both continuations survive')
  // Only the current revision of each chat remains.
  assert.equal(Object.keys(fake.stores.local!).filter(k => k.startsWith('chat:c1:')).length, 1)
})

test('the same interleaving with both writes overlapping in flight keeps both', async () => {
  const a = await panel(), b = await panel()
  await a.history.saveChat('c1', convo('Hi', 'Hello'))
  await b.history.loadChat('c1')
  // Hold panel A's write after it has read the pointer; panel B writes in the meantime.
  const gate = fake.hold('local', 'set', /^chat:c1:/)
  const aSave = a.history.saveChat('c1', convo('Hi', 'Hello', 'From A', 'ok'))
  await gate.reached
  await b.history.saveChat('c1', convo('Hi', 'Hello', 'From B', 'ok'))
  gate.open()
  await aSave
  await a.history.listChats(); await a.history.settled()
  const list = await b.history.listChats(); await b.history.settled()
  const all = await Promise.all(list.map(c => b.history.loadChat(c.id)))
  const thirds = all.map(m => texts(m).at(2)).sort()
  assert.deepEqual(thirds, ['From A', 'From B'])
})

test('saves in one line of history are not branched, and old revisions are cleaned up', async () => {
  const a = await panel()
  await a.history.saveChat('c1', convo('one'))
  await a.history.saveChat('c1', convo('one', 'two'))
  await a.history.saveChat('c1', convo('one', 'two', 'three'))
  const list = await a.history.listChats(); await a.history.settled()
  assert.equal(list.length, 1)
  assert.equal(Object.keys(fake.stores.local!).filter(k => k.startsWith('chat:c1:')).length, 1)
  assert.deepEqual(texts(await a.history.loadChat('c1')), ['one', 'two', 'three'])
})

test('a stale retry from one panel does not overwrite newer messages saved by another', async () => {
  const a = await panel(), b = await panel()
  await a.history.saveChat('c1', convo('q'))
  await b.history.loadChat('c1')
  // Panel A's save fails and stays pending.
  fake.fail('local', 'set', /^chat:c1:/)
  const failed = await a.saves.track('chat:c1', { kind: 'chat', label: 'Chat', chatId: 'c1' }, () => a.history.saveChat('c1', convo('q', 'old answer')))
  assert.equal(failed, false)
  // Panel B saves a newer conversation.
  await b.history.saveChat('c1', convo('q', 'new answer', 'follow-up'))
  // A's retry runs now: its conversation is kept, but not over B's.
  assert.equal(await a.saves.failures.get('chat:c1')!.retry(), true)
  await a.history.listChats(); await a.history.settled()
  const list = await a.history.listChats(); await a.history.settled()
  const convos = await Promise.all(list.map(c => a.history.loadChat(c.id)))
  assert.ok(convos.some(m => texts(m).includes('follow-up')), 'the newer conversation survives')
  assert.ok(convos.some(m => texts(m).includes('old answer')), 'the retried conversation survives as its own chat')
})

// --- Deletion -------------------------------------------------------------------------------------

test('a save in flight in another panel cannot resurrect a deleted chat', async () => {
  const a = await panel(), b = await panel()
  await a.history.saveChat('c1', convo('q', 'a'))
  await b.history.loadChat('c1')
  // B's save has passed the tombstone check and is about to write; A deletes in between.
  const gate = fake.hold('local', 'set', /^chat:c1:/)
  const late = b.history.saveChat('c1', convo('q', 'a', 'more'))
  await gate.reached
  await a.history.deleteChat('c1')
  gate.open()
  await late
  for (const p of [a, b]) {
    assert.equal((await p.history.listChats()).some(c => c.id === 'c1'), false)
    assert.deepEqual(await p.history.loadChat('c1'), [])
    assert.equal(await p.history.loadDraft('c1'), '')
  }
  await a.history.settled()
  assert.deepEqual(Object.keys(fake.stores.local!).filter(k => /^(chat|meta|title|pin|draft):c1/.test(k)), [], 'what the late save wrote is cleaned up')
})

test('a deleted chat whose cleanup failed is not listed, loaded or reopened', async () => {
  const a = await panel()
  await a.history.saveChat('c1', convo('q', 'a'))
  await a.history.saveDraft('c1', 'typing')
  await a.history.rememberOpen('c1')
  fake.fail('local', 'remove', /^(chat|meta|draft):c1/, Infinity)
  await a.history.deleteChat('c1')
  const b = await panel()
  assert.equal((await b.history.listChats()).length, 0)
  assert.deepEqual(await b.history.loadChat('c1'), [])
  assert.equal(await b.history.loadDraft('c1'), '')
  assert.equal(await b.history.lastOpen(), null)
})

test('a failed deletion leaves the chat whole and saveable', async () => {
  const a = await panel()
  await a.history.saveChat('c1', convo('q', 'a'))
  fake.fail('local', 'set', /^deleted:c1$/)
  await assert.rejects(a.history.deleteChat('c1'))
  assert.equal((await a.history.listChats()).length, 1)
  await a.history.saveChat('c1', convo('q', 'a', 'again'))
  assert.deepEqual(texts(await a.history.loadChat('c1')), ['q', 'a', 'again'])
})

test('renames and pins of different chats from two panels at once are both kept', async () => {
  const a = await panel(), b = await panel()
  await a.history.saveChat('c1', convo('first'))
  await a.history.saveChat('c2', convo('second'))
  const gate = fake.hold('local', 'set', /^title:c1$/)
  const rename = a.history.renameChat('c1', 'Renamed')
  await gate.reached
  await b.history.pinChat('c2', true)
  gate.open()
  await rename
  const list = await b.history.listChats()
  assert.equal(list.find(c => c.id === 'c1')?.title, 'Renamed')
  assert.equal(list.find(c => c.id === 'c2')?.pinned, true)
})

// --- Settings and credentials ---------------------------------------------------------------------

async function withProvider(p: Awaited<ReturnType<typeof panel>>, key = 'sk-old', remember = true) {
  await p.settings.loadSettings()
  return p.settings.saveProvider({ id: '', name: 'Gateway', baseUrl: 'https://gw.example/v1', remember }, key)
}

test('two panels changing different settings at once keep both, and both panels show both', async () => {
  const a = await panel(), b = await panel()
  await a.settings.loadSettings(); await b.settings.loadSettings()
  const gate = fake.hold('local', 'set', /^pref:permissionMode$/)
  a.settings.settings.value.permissionMode = 'full'
  const modeSave = a.settings.saveSettings()
  await gate.reached
  b.settings.settings.value.allowedTools = ['page https://shop.example add_to_cart']
  await b.settings.saveSettings()
  gate.open()
  await modeSave
  // onChanged reloads are async: wait for both panels to converge.
  for (let i = 0; i < 20 && !(a.settings.settings.value.allowedTools.length && b.settings.settings.value.permissionMode === 'full'); i++) await new Promise(r => setTimeout(r, 0))
  for (const p of [a, b]) {
    assert.equal(p.settings.settings.value.permissionMode, 'full')
    assert.deepEqual(p.settings.settings.value.allowedTools, ['page https://shop.example add_to_cart'])
  }
})

for (const where of ['local', 'session'] as const) {
  const remember = where === 'local'
  test(`a ${where} credential write failure keeps the previous provider and key working`, async () => {
    const a = await panel()
    const saved = await withProvider(a, 'sk-old', remember)
    fake.fail(where, 'set', /^cred:/)
    await assert.rejects(a.settings.saveProvider({ ...saved, baseUrl: 'https://new.example/v1' }, 'sk-new'))
    const b = await panel(); await b.settings.loadSettings()
    const [p] = b.settings.settings.value.providers
    assert.equal(p?.baseUrl, 'https://gw.example/v1', 'the old endpoint is still the provider')
    assert.equal(b.settings.keys.value[p!.id], 'sk-old', 'paired with its old key')
    assert.equal(Object.keys({ ...fake.stores.local, ...fake.stores.session }).filter(k => k.startsWith('cred:')).length, 1, 'no orphan key')
  })

  test(`a ${where} provider saved after its key failed to save leaves no wrong pairing`, async () => {
    const a = await panel()
    const saved = await withProvider(a, 'sk-old', remember)
    fake.fail('local', 'set', /^provider:/)
    await assert.rejects(a.settings.saveProvider({ ...saved, baseUrl: 'https://new.example/v1' }, 'sk-new'))
    const b = await panel(); await b.settings.loadSettings()
    const [p] = b.settings.settings.value.providers
    assert.equal(b.settings.settings.value.providers.length, 1)
    assert.equal(p?.baseUrl, 'https://gw.example/v1')
    assert.equal(b.settings.keys.value[p!.id], 'sk-old')
    assert.equal(a.settings.settings.value.providers[0]?.baseUrl, 'https://gw.example/v1', 'the failing panel rolls back too')
  })

  test(`a ${where} old-key cleanup failure after a successful save leaves the new pairing usable`, async () => {
    const a = await panel()
    const saved = await withProvider(a, 'sk-old', remember)
    fake.fail(where, 'remove', new RegExp(`^cred:${saved.id}$`), Infinity)
    const next = await a.settings.saveProvider({ ...saved, baseUrl: 'https://new.example/v1' }, 'sk-new')
    const b = await panel(); await b.settings.loadSettings()
    const [p] = b.settings.settings.value.providers
    assert.equal(p?.id, next.id)
    assert.equal(p?.baseUrl, 'https://new.example/v1')
    assert.equal(b.settings.keys.value[next.id], 'sk-new')
    assert.equal(b.settings.settings.value.providerId, next.id)
  })
}

test('editing one of several providers or MCP servers saves (items kept from the reactive list)', async () => {
  // Uses Vue's real reactivity, as the panel does: the kept items are proxies.
  const a = await panel()
  const first = await withProvider(a, 'sk-1')
  await a.settings.saveProvider({ id: '', name: 'Second', baseUrl: 'https://second.example/v1', remember: true }, 'sk-2')
  const edited = await a.settings.saveProvider({ ...first, name: 'Renamed' }, 'sk-1')
  const s1 = await a.settings.saveMcpServer({ id: '', name: 'one', url: 'https://one.example/mcp', remember: true }, '')
  await a.settings.saveMcpServer({ id: '', name: 'two', url: 'https://two.example/mcp', remember: true }, '')
  await a.settings.saveMcpServer({ ...s1, allowAll: true }, '')
  const b = await panel(); await b.settings.loadSettings()
  assert.deepEqual(b.settings.settings.value.providers.map(p => p.name).sort(), ['Renamed', 'Second'])
  assert.equal(b.settings.keys.value[edited.id], 'sk-1')
  assert.deepEqual(b.settings.settings.value.mcpServers.map(s => `${s.name}:${!!s.allowAll}`).sort(), ['one:true', 'two:false'])
})

test('switching a credential between remembered and session leaves it in exactly one area', async () => {
  const a = await panel()
  const saved = await withProvider(a, 'sk-1', true)
  const next = await a.settings.saveProvider({ ...saved, remember: false }, 'sk-1')
  const local = Object.keys(fake.stores.local!).filter(k => k.startsWith('cred:'))
  const sess = Object.keys(fake.stores.session!).filter(k => k.startsWith('cred:'))
  assert.deepEqual(local, [])
  assert.deepEqual(sess, [`cred:${next.id}`])
})

// --- Migration ------------------------------------------------------------------------------------

function legacy() {
  fake.stores.local = {
    chats: [
      { id: 'old1', title: 'How long does the cake bake?', updatedAt: 1, model: 'm' },
      { id: 'old2', title: 'My renamed chat', updatedAt: 2, renamed: true, pinned: true }
    ],
    'chat:old1': convo('How long does the cake bake?', '38 minutes'),
    'chat:old2': convo('Original question', 'Answer'),
    'draft:old1': 'unsent',
    openChat: 'old2',
    settings: {
      providers: [{ id: 'pr1', name: 'GW', baseUrl: 'https://gw.example/v1', remember: true }, { id: 'pr2', name: 'Temp', baseUrl: 'https://t.example/v1', remember: false }],
      providerId: 'pr1', model: 'm', systemPrompt: 'Be brief', permissionMode: 'manual',
      mcpServers: [{ id: 'mc1', name: 'notes', url: 'https://mcp.example', remember: true }],
      allowedTools: ['mcp https://mcp.example add_note']
    },
    keys: { pr1: 'sk-remembered', mc1: 'tok-remembered' }
  }
  fake.stores.session = { keys: { pr2: 'sk-session' } }
}

async function checkMigrated() {
  const p = await panel()
  await p.settings.loadSettings()
  const list = await p.history.listChats()
  assert.deepEqual(list.map(c => [c.id, c.title, !!c.renamed, !!c.pinned]), [
    ['old2', 'My renamed chat', true, true],
    ['old1', 'How long does the cake bake?', false, false]
  ], 'automatic titles are kept, renames and pins carried over')
  assert.deepEqual(texts(await p.history.loadChat('old1')), ['How long does the cake bake?', '38 minutes'])
  assert.equal(await p.history.loadDraft('old1'), 'unsent')
  assert.equal(await p.history.lastOpen(), 'old2')
  const s = p.settings.settings.value
  assert.equal(s.providers.length, 2); assert.equal(s.providerId, 'pr1'); assert.equal(s.model, 'm')
  assert.equal(s.systemPrompt, 'Be brief'); assert.equal(s.permissionMode, 'manual')
  assert.equal(s.mcpServers[0]?.name, 'notes'); assert.deepEqual(s.allowedTools, ['mcp https://mcp.example add_note'])
  assert.deepEqual(p.settings.keys.value, { pr1: 'sk-remembered', mc1: 'tok-remembered', pr2: 'sk-session' })
  assert.equal(fake.stores.session!['cred:pr2'], 'sk-session', 'a session credential stays in session storage')
  assert.equal(fake.stores.local!['cred:pr2'], undefined)
  for (const k of ['chats', 'settings', 'keys', 'chat:old1', 'chat:old2']) assert.equal(k in fake.stores.local!, false, `${k} removed`)
  assert.equal('keys' in fake.stores.session!, false)
  assert.equal(fake.stores.local!.layout, 2)
}

test('migration moves a populated legacy profile, keeping titles, drafts and both credential areas', async () => {
  legacy()
  await checkMigrated()
})

test('migration whose cleanup fails is redone on the next start', async () => {
  legacy()
  const first = await panel()
  fake.fail('local', 'remove', /^(chats|settings|keys|chat:old)/)
  await assert.rejects(first.settings.loadSettings())
  assert.equal(fake.stores.local!.layout, undefined, 'no marker after a failed cleanup')
  fake.clear()
  await checkMigrated()
})

test('migration interrupted after copying does not overwrite newer writes on the next start', async () => {
  legacy()
  const first = await panel()
  fake.fail('local', 'remove', /^chats$/)
  await assert.rejects(first.settings.loadSettings())
  fake.clear()
  // Between the two starts, the user renamed a chat and changed the mode in the new layout.
  fake.stores.local!['title:old1'] = 'Renamed since'
  fake.stores.local!['pref:permissionMode'] = 'full'
  const p = await panel()
  await p.settings.loadSettings()
  assert.equal((await p.history.listChats()).find(c => c.id === 'old1')?.title, 'Renamed since')
  assert.equal(p.settings.settings.value.permissionMode, 'full')
})

test('two panels starting at once both finish migration with nothing duplicated', async () => {
  legacy()
  const a = await panel(), b = await panel()
  await Promise.all([a.settings.loadSettings(), b.settings.loadSettings()])
  await checkMigrated()
  assert.equal(Object.keys(fake.stores.local!).filter(k => k.startsWith('chat:old1:')).length, 1)
})

test('without getKeys (Chrome before 130) storage still lists and migrates', async () => {
  fake = installFakeChrome({ getKeys: false })
  legacy()
  await checkMigrated()
  const p = await panel()
  await p.history.saveChat('new', convo('hello'))
  assert.ok((await p.history.listChats()).some(c => c.id === 'new'))
})
