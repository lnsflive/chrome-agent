// Turning passphrase protection on, changing and removing it, over the real modules and an
// in-memory chrome.storage: every persistent secret copy is converted or removed, a failed or
// interrupted switch changes nothing, and unreadable records are never replaced. Synthetic values.
import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { installFakeChrome } from './fake-chrome.ts'
import { panel } from './panels.ts'

let fake: ReturnType<typeof installFakeChrome>
beforeEach(() => { fake = installFakeChrome() })

const FAST = 1000
const S1 = 'synthetic-secret-alpha', S2 = 'synthetic-secret-bravo', OLD = 'synthetic-secret-older', ORPHAN = 'synthetic-secret-orphan'
const KEY = 'synthetic-provider-key', TOKEN = 'synthetic-mcp-token', SESSION_ONLY = 'synthetic-session-only'
const localText = () => JSON.stringify(fake.stores.local)
const plaintextIn = (...values: string[]) => values.filter(v => localText().includes(v))
const restart = async () => { fake.stores.session = {}; return panel() }

// A profile with every kind of copy: a current remembered secret, an older revision left by an
// interrupted move, a value without metadata, a remembered copy behind an entry now session only,
// an Env value, a session-only secret, and remembered and session credentials.
async function populated() {
  const p = await panel()
  const a = await p.vault.saveEntry({ name: 'PW', kind: 'secret', remember: true, value: S1 })
  const env = await p.vault.saveEntry({ name: 'BASE', kind: 'env', remember: true, value: 'https://env.example.test' })
  const sess = await p.vault.saveEntry({ name: 'TEMP', kind: 'secret', remember: false, value: SESSION_ONLY })
  // An older revision of PW that a failed cleanup left behind.
  fake.stores.local![`vault:${a.id}:0old`] = { id: a.id, name: 'PW', kind: 'secret', remember: true, updatedAt: 1 }
  fake.stores.local![`vaultval:${a.id}:0old`] = OLD
  // A value whose metadata write never happened.
  fake.stores.local!['vaultval:ghost:1'] = ORPHAN
  // Entry B is session only now, with its remembered record still in local storage.
  const b = await p.vault.saveEntry({ name: 'MOVED', kind: 'secret', remember: false, value: S2 })
  fake.stores.local![`vault:${b.id}:0old`] = { id: b.id, name: 'MOVED', kind: 'secret', remember: true, updatedAt: 1 }
  fake.stores.local![`vaultval:${b.id}:0old`] = S2
  fake.stores.local!['cred:prov1'] = KEY
  fake.stores.local!['cred:mcp1'] = TOKEN
  fake.stores.session!['cred:sess1'] = 'synthetic-session-key'
  await p.vault.loadVault()
  return { p, a, b, env, sess }
}

test('enabling: every remembered secret copy is sealed or removed; Env, names and session records stay readable', async () => {
  const { p, a, env, sess } = await populated()
  assert.deepEqual(plaintextIn(S1, S2, OLD, ORPHAN, KEY, TOKEN).length, 6, 'the profile starts with plaintext copies')
  const to = await p.lock.createConfig('synthetic pass', 0, FAST)
  assert.equal(await p.protect.convert(null, to), 1)
  assert.deepEqual(plaintextIn(S1, S2, OLD, ORPHAN, KEY, TOKEN), [], 'no secret is readable in local storage')
  assert.ok(!localText().includes(SESSION_ONLY), 'session-only values never reach local storage')
  assert.equal(fake.stores.session![`vaultval:${sess.id}:${sess.rev}`], SESSION_ONLY, 'session records are left as they are')
  assert.equal(fake.stores.session!['cred:sess1'], 'synthetic-session-key')
  assert.equal(fake.stores.local![`vaultval:${env.id}:${env.rev}`], 'https://env.example.test', 'Env stays readable')
  const sealed = fake.stores.local![`vaultval:${a.id}:${a.rev}`]
  assert.ok(p.lock.isSealed(sealed))
  assert.equal(await p.lock.open(to.unlocked, `vaultval:${a.id}:${a.rev}`, sealed), S1)
  assert.equal(await p.lock.open(to.unlocked, 'cred:prov1', fake.stores.local!['cred:prov1']), KEY)
  assert.ok(!Object.keys(fake.stores.local!).some(k => k.includes(':0old') || k.includes('ghost')), 'obsolete copies are gone')
  assert.ok(fake.stores.session!['lock:unlocked'], 'this window stays unlocked')
  assert.ok(!localText().includes('synthetic pass'), 'the passphrase is never stored')
})

test('a legacy profile (single keys blob) is migrated first and then protected', async () => {
  fake.stores.local!.keys = { prov1: KEY }
  fake.stores.local!.settings = { providers: [{ id: 'prov1', name: 'P', baseUrl: 'https://p.example.test' }] }
  const p = await panel()
  const to = await p.lock.createConfig('synthetic pass', 0, FAST)
  await p.protect.convert(null, to)
  assert.deepEqual(plaintextIn(KEY), [])
  assert.ok(!('keys' in fake.stores.local!))
  assert.equal(await p.lock.open(to.unlocked, 'cred:prov1', fake.stores.local!['cred:prov1']), KEY)
})

for (const [what, rule] of [
  ['a failed switch', { message: 'synthetic write failure' }],
  ['a full disk', { message: 'QUOTA_BYTES quota exceeded' }]
] as const) {
  test(`${what} changes nothing a user can see, and a retry after a restart completes`, async () => {
    const { p, a } = await populated()
    const to = await p.lock.createConfig('synthetic pass', 0, FAST)
    fake.fail('local', 'set', /^lock:config$/, 1, rule.message)
    await assert.rejects(p.protect.convert(null, to))
    assert.ok(!('lock:config' in fake.stores.local!), 'not switched')
    assert.equal(fake.stores.local![`vaultval:${a.id}:${a.rev}`], S1, 'current records are as they were, readable')
    assert.equal(fake.stores.local!['cred:prov1'], KEY)
    assert.ok(!Object.keys(fake.stores.local!).some(k => k.includes(':0old')), 'only unused copies were removed')
    const q = await restart()
    const again = await q.lock.createConfig('synthetic pass', 0, FAST)
    await q.protect.convert(null, again)
    assert.deepEqual(plaintextIn(S1, KEY, TOKEN), [])
  })
}

test('a failed removal of an obsolete copy stops before the switch', async () => {
  const { p } = await populated()
  const to = await p.lock.createConfig('synthetic pass', 0, FAST)
  fake.fail('local', 'remove', /0old|ghost/, 1)
  await assert.rejects(p.protect.convert(null, to))
  assert.ok(!('lock:config' in fake.stores.local!), 'not switched while an old copy remains')
})

test('an unreadable record stops the conversion and is never replaced', async () => {
  const { p } = await populated()
  const first = await p.lock.createConfig('synthetic pass', 0, FAST)
  await p.protect.convert(null, first)
  // Tampered: one byte of a sealed credential changed.
  const rec = fake.stores.local!['cred:prov1'] as { ct: string }
  const bytes = Uint8Array.from(atob(rec.ct), c => c.charCodeAt(0)); bytes[0]! ^= 1
  rec.ct = btoa(String.fromCharCode(...bytes))
  const before = structuredClone(fake.stores.local)
  await assert.rejects(p.protect.convert(first.unlocked, null), /could not be read/)
  assert.deepEqual(fake.stores.local, before, 'nothing changed, the damaged record is kept as it is')
  // Without the key, sealed records cannot be converted either.
  await assert.rejects(p.protect.convert(null, await p.lock.createConfig('x', 1, FAST)), /changed in another window/)
})

test('changing the passphrase re-seals every record under the new version; the old key opens nothing', async () => {
  const { p, a } = await populated()
  const first = await p.lock.createConfig('synthetic pass', 0, FAST)
  await p.protect.convert(null, first)
  const second = await p.lock.createConfig('synthetic pass two', 1, FAST)
  assert.equal(await p.protect.convert(first.unlocked, second), 2)
  const k = `vaultval:${a.id}:${a.rev}`
  assert.equal((fake.stores.local![k] as { k: number }).k, 2)
  assert.equal(await p.lock.open(second.unlocked, k, fake.stores.local![k]), S1)
  await assert.rejects(p.lock.open(first.unlocked, k, fake.stores.local![k]))
  await assert.rejects(p.lock.unlockWith('synthetic pass', fake.stores.local!['lock:config'] as never), p.lock.WrongPassphrase)
})

test('removing protection decrypts every record; a later passphrase gets a newer version', async () => {
  const { p, a } = await populated()
  const first = await p.lock.createConfig('synthetic pass', 0, FAST)
  await p.protect.convert(null, first)
  assert.equal(await p.protect.convert(first.unlocked, null), 0)
  assert.equal(fake.stores.local![`vaultval:${a.id}:${a.rev}`], S1)
  assert.equal(fake.stores.local!['cred:prov1'], KEY)
  assert.ok(!('lock:unlocked' in fake.stores.session!))
  assert.deepEqual(fake.stores.local!['lock:config'], { format: 1, version: 0, last: 1 })
  await assert.rejects(p.protect.convert(null, await p.lock.createConfig('again', 0, FAST)), /newer version/, 'a version is never reused')
  assert.equal(await p.protect.convert(null, await p.lock.createConfig('again', 1, FAST)), 2)
})

test('two panels converting at once: one wins, the other is told and changes nothing', async () => {
  const { p } = await populated()
  const q = await panel()
  const [r1, r2] = await Promise.allSettled([
    p.protect.convert(null, await p.lock.createConfig('pass one', 0, FAST)),
    q.protect.convert(null, await q.lock.createConfig('pass two', 0, FAST))
  ])
  const ok = [r1, r2].filter(r => r.status === 'fulfilled')
  const refused = [r1, r2].filter(r => r.status === 'rejected')
  assert.equal(ok.length, 1, 'exactly one conversion ran')
  assert.match(String((refused[0] as PromiseRejectedResult).reason), /another window|newer version/)
  assert.deepEqual(plaintextIn(S1, KEY, TOKEN), [])
})

test('a restart forgets the unlock; the passphrase brings it back, a wrong one does not', async () => {
  const { p } = await populated()
  const to = await p.lock.createConfig('synthetic pass', 0, FAST)
  await p.protect.convert(null, to)
  const q = await restart()
  const { config } = await q.protect.readConfig()
  assert.equal(await q.lock.importUnlocked(fake.stores.session!['lock:unlocked'], config), null, 'locked after restart')
  await assert.rejects(q.lock.unlockWith('wrong', config!), q.lock.WrongPassphrase)
  const u = await q.lock.unlockWith('synthetic pass', config!)
  assert.equal(await q.lock.open(u, 'cred:prov1', fake.stores.local!['cred:prov1']), KEY)
})

test('a save started while a conversion is switching waits for it, then lands sealed, with no stale copy', async () => {
  const { p, a } = await populated()
  const q = await panel()
  await q.vault.loadVault()
  const to = await p.lock.createConfig('synthetic pass', 0, FAST)
  const gate = fake.hold('local', 'set', /^lock:config$/)
  const converting = p.protect.convert(null, to)
  await gate.reached
  // Another window saves a new value for PW while the switch is held: it waits for the conversion.
  const saving = q.vault.saveEntry({ id: a.id, name: 'PW', kind: 'secret', remember: true, value: 'synthetic-secret-raced' })
  await new Promise(r => setTimeout(r, 20))
  gate.open()
  await converting
  await saving
  assert.deepEqual(plaintextIn('synthetic-secret-raced', S1, OLD), [], 'the new value is sealed too')
  const recs = Object.keys(fake.stores.local!).filter(k => k.startsWith(`vault:${a.id}:`))
  assert.equal(recs.length, 1, 'one record of PW is left')
  const r = await panel()
  await r.vault.loadVault()
  assert.equal((await r.vault.resolveEntry('PW'))?.value, 'synthetic-secret-raced', 'the newer save is the one kept')
})

test('while protected: remembered saves are sealed; locked, they are refused and typing a remembered secret says why', async () => {
  const { p } = await populated()
  const to = await p.lock.createConfig('synthetic pass', 0, FAST)
  await p.protect.convert(null, to)
  const n = await p.vault.saveEntry({ name: 'NEWPW', kind: 'secret', remember: true, value: 'synthetic-secret-new' })
  assert.deepEqual(plaintextIn('synthetic-secret-new'), [])
  assert.equal((await p.vault.resolveEntry('NEWPW'))?.value, 'synthetic-secret-new')
  // Env is still readable on disk.
  await p.vault.saveEntry({ name: 'ENV2', kind: 'env', remember: true, value: 'readable-env' })
  assert.ok(localText().includes('readable-env'))
  // Lock: the value stays out of reach, and redaction still knows it.
  await p.unlock.lockNow()
  await assert.rejects(p.vault.resolveEntry('NEWPW'), /protected by your passphrase/)
  await assert.rejects(p.input.resolveText('{{vault:NEWPW}}'), /protected by your passphrase/)
  await assert.rejects(p.vault.saveEntry({ name: 'MORE', kind: 'secret', remember: true, value: 'synthetic-more' }), /protected by your passphrase/)
  assert.deepEqual(plaintextIn('synthetic-more'), [])
  const session = await p.vault.saveEntry({ name: 'SESS', kind: 'secret', remember: false, value: 'synthetic-sess' })
  assert.ok(session, 'session-only entries work while locked')
  assert.ok((await p.redact.currentSecrets()).includes('synthetic-secret-new'), 'a value typed before the lock is still scrubbed')
  await p.unlock.unlock('synthetic pass')
  assert.equal((await p.vault.resolveEntry('NEWPW'))?.value, 'synthetic-secret-new')
})

test('credentials: sealed on save, locked keys block requests before they are sent, other panels follow', async () => {
  const p = await panel(), q = await panel()
  await p.settings.loadSettings(); await q.settings.loadSettings()
  const prov = await p.settings.saveProvider({ id: '', name: 'P', baseUrl: 'https://p.example.test', remember: true } as never, KEY)
  const to = await p.lock.createConfig('synthetic pass', 0, FAST)
  await p.protect.convert(null, to)
  await p.settings.loadSettings()
  assert.equal(p.settings.usableKey(prov.id), KEY)
  const prov2 = await p.settings.saveProvider({ id: '', name: 'P2', baseUrl: 'https://p2.example.test', remember: true } as never, 'synthetic-key-two')
  assert.deepEqual(plaintextIn(KEY, 'synthetic-key-two'), [])
  await p.unlock.lockNow()
  await q.settings.loadSettings()
  assert.throws(() => q.settings.usableKey(prov2.id), /protected by your passphrase/, 'another panel sees it locked')
  await assert.rejects(q.settings.saveProvider({ ...prov2, name: 'P2b' } as never, ''), /protected by your passphrase/, 'an edit cannot save it without its key')
  await q.unlock.unlock('synthetic pass')
  await q.settings.loadSettings()
  assert.equal(q.settings.usableKey(prov2.id), 'synthetic-key-two')
})

// --- Writes racing a conversion (each conversion and each remembered write hold one lock) -----------

test('a remembered save in progress when a conversion starts: the conversion waits for it, and the value ends sealed', async () => {
  const p = await panel(), q = await panel()
  await q.vault.loadVault()
  const to = await p.lock.createConfig('synthetic pass', 0, FAST)
  const gate = fake.hold('local', 'set', /^vaultval:/)
  const save = q.vault.saveEntry({ name: 'PW', kind: 'secret', remember: true, value: 'synthetic-plain-race' })
  await gate.reached
  const converting = p.protect.convert(null, to)
  await new Promise(r => setTimeout(r, 20))
  assert.ok(!('lock:config' in fake.stores.local!), 'the conversion has not started while the write is in progress')
  // The write completes inside the lock; whatever the saving window does next (or if it closes)
  // does not matter: the conversion reads after it.
  gate.open()
  await save
  await converting
  assert.deepEqual(plaintextIn('synthetic-plain-race'), [], 'no plaintext with protection on')
})

test('a write sealed under the old version, in progress during a change: the change waits and re-seals it; remove still works', async () => {
  const p = await panel(), q = await panel()
  const v1 = await p.lock.createConfig('synthetic pass', 0, FAST)
  await p.protect.convert(null, v1)
  await q.vault.loadVault()
  const gate = fake.hold('local', 'set', /^vaultval:/)
  const save = q.vault.saveEntry({ name: 'PW', kind: 'secret', remember: true, value: 'synthetic-v1-race' })
  await gate.reached
  const v2 = await p.lock.createConfig('synthetic pass two', 1, FAST)
  const changing = p.protect.convert(v1.unlocked, v2)
  gate.open()
  await save
  await changing
  const k = Object.keys(fake.stores.local!).find(x => x.startsWith('vaultval:'))!
  assert.equal((fake.stores.local![k] as { k: number }).k, 2, 'sealed under the new version')
  assert.equal(await p.protect.convert(v2.unlocked, null), 0, 'removing protection is not blocked')
  assert.ok(localText().includes('synthetic-v1-race'))
})

test('a credential removed while a conversion runs is never written back', async () => {
  const p = await panel(), q = await panel()
  await p.settings.loadSettings(); await q.settings.loadSettings()
  const prov = await q.settings.saveProvider({ id: '', name: 'P', baseUrl: 'https://p.example.test', remember: true } as never, KEY)
  await q.settings.loadSettings()
  // An obsolete copy, so the conversion pauses on its removal: after it has read every credential
  // and before its switch.
  fake.stores.local!['vaultval:ghost:1'] = 'synthetic-ghost'
  const to = await p.lock.createConfig('synthetic pass', 0, FAST)
  const gate = fake.hold('local', 'remove', /ghost/)
  const converting = p.protect.convert(null, to)
  await gate.reached
  // The other window removes the provider meanwhile; its key removal waits for the conversion.
  const removing = q.settings.removeProvider(prov.id)
  await new Promise(r => setTimeout(r, 20))
  gate.open()
  await converting
  await removing
  assert.ok(!(`cred:${prov.id}` in fake.stores.local!), 'the removed key stays removed')
  await p.protect.convert(to.unlocked, null)
  assert.deepEqual(plaintextIn(KEY), [], 'and does not come back when protection is removed')
})

test('a move to session whose old value cleanup fails keeps the entry (a value without metadata never comes back)', async () => {
  const p = await panel()
  const a = await p.vault.saveEntry({ name: 'PW', kind: 'secret', remember: true, value: 'synthetic-aaaa' })
  fake.fail('local', 'remove', /^vaultval:/, 1)
  await p.vault.saveEntry({ id: a.id, name: 'PW', kind: 'secret', remember: false })
  fake.clear()
  await p.vault.loadVault()
  assert.deepEqual(p.vault.entries.value.map(e => [e.name, e.remember]), [['PW', false]], 'the entry is there, session only')
  assert.equal((await p.vault.resolveEntry('PW'))?.value, 'synthetic-aaaa')
  const after = await restart()
  await after.vault.loadVault()
  assert.deepEqual(after.vault.entries.value, [], 'nothing reactivates after a restart')
})

test('a vault record whose metadata cannot be read is kept and its value protected, never deleted', async () => {
  const p = await panel()
  fake.stores.local!['vault:bad:1'] = { id: 'bad', name: 'not a valid name!', kind: 'secret', remember: true, updatedAt: 1 }
  fake.stores.local!['vaultval:bad:1'] = 'synthetic-malformed'
  const to = await p.lock.createConfig('synthetic pass', 0, FAST)
  await p.protect.convert(null, to)
  assert.ok('vault:bad:1' in fake.stores.local! && 'vaultval:bad:1' in fake.stores.local!, 'kept')
  assert.deepEqual(plaintextIn('synthetic-malformed'), [], 'its value is sealed')
  await p.protect.convert(to.unlocked, null)
  assert.equal(fake.stores.local!['vaultval:bad:1'], 'synthetic-malformed', 'and restored on removal')
})

test('an edit cannot drop a damaged credential by saving without a key', async () => {
  const p = await panel()
  await p.settings.loadSettings()
  const prov = await p.settings.saveProvider({ id: '', name: 'P', baseUrl: 'https://p.example.test', remember: true } as never, KEY)
  fake.stores.local![`cred:${prov.id}`] = { v: 1, k: 9, iv: 'AAAA', ct: 'AAAA' }
  await p.settings.loadSettings()
  assert.ok(p.settings.unreadableKeys.value.has(prov.id))
  await assert.rejects(p.settings.saveProvider({ ...prov, name: 'P2' } as never, ''), /could not be read/)
  assert.throws(() => p.settings.usableKey(prov.id), /could not be read/, 'and it is never sent as an empty key')
  assert.ok(`cred:${prov.id}` in fake.stores.local!, 'the damaged record is kept')
})

test('a protected write waiting behind a conversion does not hold up this panel\'s queue; chat saves wait for the conversion, then land in its form', async () => {
  const p = await panel(), q = await panel()
  await p.settings.loadSettings(); await q.settings.loadSettings()
  // Another window converts (paused before its switch, holding the lock exclusive).
  fake.stores.local!['vaultval:ghost:1'] = 'synthetic-ghost'
  const gate = fake.hold('local', 'remove', /ghost/)
  const converting = q.protect.convert(null, await q.lock.createConfig('synthetic pass', 0, FAST))
  await gate.reached
  // This panel queues a remembered-secret save and a draft save. Both wait for the lock, outside
  // the queue; an unrelated write (a pin, the open chat) runs at once in the same panel.
  const secret = p.vault.saveEntry({ name: 'PW', kind: 'secret', remember: true, value: 'synthetic-queued' })
  const draft = p.history.saveDraft('c1', 'an ordinary draft')
  await new Promise(r => setTimeout(r, 10))
  const t0 = Date.now()
  await p.history.rememberOpen('c1')
  await p.history.pinChat('c1', true)
  assert.ok(Date.now() - t0 < 500, 'writes that need no lock do not wait behind those waiting for it')
  assert.equal(fake.stores.local!['draft:c1'], undefined, 'the draft waits: nothing lands mid-conversion')
  gate.open()
  await converting
  await secret
  await draft
  assert.equal(fake.stores.local!['draft:c1'], 'an ordinary draft', 'then lands, in the form after the switch')
  assert.deepEqual(plaintextIn('synthetic-queued'), [], 'the queued secret lands sealed')
})
