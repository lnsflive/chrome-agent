// The passphrase format (src/lib/lock.ts) over Node's Web Crypto: derivation, sealing, the
// verifier, tampering, versions and the shared unlock. Passphrases and values are synthetic.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as lock from '../src/lib/lock.ts'

const FAST = 1000
const PASS = 'synthetic passphrase one'

test('a new configuration stores the format, a fresh salt, the iteration count and a verifier, never the passphrase', async () => {
  const { config } = await lock.createConfig(PASS)
  assert.equal(config.format, lock.FORMAT)
  assert.equal(config.version, 1)
  assert.equal(config.kdf.iterations, lock.ITERATIONS, 'the default count is stored with the config')
  assert.ok(config.kdf.iterations >= 600_000)
  assert.equal(atob(config.kdf.salt).length, 16)
  assert.ok(!JSON.stringify(config).includes(PASS))
  const other = await lock.createConfig(PASS, 0, FAST)
  assert.notEqual(other.config.kdf.salt, config.kdf.salt, 'salt is random per config')
})

test('the right passphrase unlocks, a wrong one is told apart', async () => {
  const { config } = await lock.createConfig(PASS, 0, FAST)
  const u = await lock.unlockWith(PASS, config)
  assert.equal(u.version, 1)
  await assert.rejects(lock.unlockWith('not it', config), lock.WrongPassphrase)
  await assert.rejects(lock.unlockWith('', config), /Enter a passphrase/)
})

test('records round-trip, with a fresh IV each write and no plaintext in the record', async () => {
  const { unlocked } = await lock.createConfig(PASS, 0, FAST)
  const value = { secret: 'synthetic-value-9', n: 3 }
  const a = await lock.seal(unlocked, 'vaultval:x:1', value)
  const b = await lock.seal(unlocked, 'vaultval:x:1', value)
  assert.notEqual(a.iv, b.iv)
  assert.notEqual(a.ct, b.ct)
  assert.ok(!JSON.stringify(a).includes('synthetic-value-9'))
  assert.deepEqual(await lock.open(unlocked, 'vaultval:x:1', a), value)
  assert.ok(lock.isSealed(a) && !lock.isSealed('plain') && !lock.isSealed({ v: 1 }))
})

test('large records seal and open (chunked encoding)', async () => {
  const { unlocked } = await lock.createConfig(PASS, 0, FAST)
  const big = 'x'.repeat(2_000_000)
  assert.equal(await lock.open(unlocked, 'chat:c:1', await lock.seal(unlocked, 'chat:c:1', big)), big)
})

test('altered, moved, replayed or unknown records are unreadable, never defaults', async () => {
  const { unlocked } = await lock.createConfig(PASS, 0, FAST)
  const s = await lock.seal(unlocked, 'cred:p1', 'synthetic-key')
  const flipped = { ...s, ct: btoa(String.fromCharCode(...Uint8Array.from(atob(s.ct), (c, i) => i === 0 ? c.charCodeAt(0) ^ 1 : c.charCodeAt(0)))) }
  await assert.rejects(lock.open(unlocked, 'cred:p1', flipped), lock.Unreadable)
  await assert.rejects(lock.open(unlocked, 'cred:p2', s), lock.Unreadable, 'bound to its storage key')
  await assert.rejects(lock.open(unlocked, 'cred:p1', { ...s, k: 2 }), lock.Unreadable, 'bound to its key version')
  await assert.rejects(lock.open(unlocked, 'cred:p1', { ...s, v: 2 }), lock.Unreadable, 'unknown format')
  await assert.rejects(lock.open(unlocked, 'cred:p1', 'synthetic-key'), lock.Unreadable, 'plaintext is not accepted as protected')
})

test('a changed passphrase is a new version with a new salt; old keys open nothing new', async () => {
  const first = await lock.createConfig(PASS, 0, FAST)
  const second = await lock.createConfig('synthetic passphrase two', first.config.version, FAST)
  assert.equal(second.config.version, 2)
  assert.notEqual(second.config.kdf.salt, first.config.kdf.salt)
  const rec = await lock.seal(second.unlocked, 'cred:p1', 'v')
  await assert.rejects(lock.open(first.unlocked, 'cred:p1', rec), lock.Unreadable)
  await assert.rejects(lock.unlockWith(PASS, second.config), lock.WrongPassphrase)
})

test('the shared unlock survives serialization and is refused for another version or a wrong key', async () => {
  const { config, unlocked } = await lock.createConfig(PASS, 0, FAST)
  const saved = await lock.exportUnlocked(unlocked)
  const back = await lock.importUnlocked(JSON.parse(JSON.stringify(saved)), config)
  assert.ok(back)
  assert.equal(await lock.open(back!, 'x', await lock.seal(unlocked, 'x', 'ok')), 'ok')
  assert.equal(await lock.importUnlocked({ ...saved, version: 2 }, config), null)
  const other = await lock.createConfig(PASS, 0, FAST)
  assert.equal(await lock.importUnlocked(await lock.exportUnlocked(other.unlocked), config), null, 'a key that does not open the verifier')
  assert.equal(await lock.importUnlocked(saved, null), null)
})
