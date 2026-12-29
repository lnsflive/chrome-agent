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
