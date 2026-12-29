// The vault store over the real module and an in-memory chrome.storage: where entries live, what
// survives a failed write, and two panels seeing the same entries. Values are synthetic markers.
import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { installFakeChrome } from './fake-chrome.ts'
import { panel } from './panels.ts'

let fake: ReturnType<typeof installFakeChrome>
beforeEach(() => { fake = installFakeChrome() })

const SECRET = 'synthetic-secret-7Q2'
// Entry ids that have a complete record (metadata and value of one revision) in an area, and how
// many vault keys the area holds in total.
const keysIn = (a: 'local' | 'session') => Object.keys(fake.stores[a]!).filter(k => /^vault(val)?:/.test(k)).sort()
const recordsIn = (a: 'local' | 'session', id: string) => keysIn(a).filter(k => k.startsWith(`vault:${id}:`)).filter(k => k.replace(/^vault:/, 'vaultval:') in fake.stores[a]!).length
const pair = (id: string) => [`vault:${id}`, `vaultval:${id}`]
const only = (a: 'local' | 'session', id: string) => assert.deepEqual(keysIn(a).map(k => k.replace(/:[^:]+$/, '')), pair(id), `${a} holds exactly one record of ${id}`)
// A browser restart: session storage is cleared and a new panel reads what is left.
const restart = async () => { fake.stores.session = {}; return panel() }
const settle = async (until: () => boolean) => { for (let i = 0; i < 50 && !until(); i++) await new Promise(r => setTimeout(r, 0)) }

test('a new entry is session-only by default and remembered ones go to local storage only', async () => {
  const p = await panel()
  const s = await p.vault.saveEntry({ name: 'LOGIN_PASSWORD', kind: 'secret', remember: false, value: SECRET })
  only('session', s.id)
  assert.deepEqual(keysIn('local'), [])
  const e = await p.vault.saveEntry({ name: 'BASE_URL', kind: 'env', remember: true, value: ' https://example.test ' })
  only('local', e.id)
  assert.equal(await p.vault.envValue(e.id), ' https://example.test ', 'whitespace is kept')
  assert.equal(await p.vault.envValue(s.id), undefined, 'a secret is never read back for the UI')
})

test('names are validated: format, case-sensitive uniqueness, empty and oversized values', async () => {
  const p = await panel()
  await p.vault.saveEntry({ name: 'TOKEN', kind: 'secret', remember: false, value: 'xxxx' })
  for (const [input, why] of [
    [{ name: '1BAD', value: 'x' }, /letters, digits/],
    [{ name: 'has-dash', value: 'x' }, /letters, digits/],
    [{ name: 'TOKEN', value: 'x' }, /already an entry/],
    [{ name: 'EMPTY', value: '' }, /Enter a value/],
    [{ name: 'BIG', value: 'x'.repeat(5001) }, /5000/],
    [{ name: 'SHORT', value: 'abc' }, /at least 4/]
  ] as const) await assert.rejects(p.vault.saveEntry({ kind: 'secret', remember: false, ...input }), why)
  await p.vault.saveEntry({ name: 'token', kind: 'secret', remember: false, value: 'yyyy' })
  assert.deepEqual(p.vault.entries.value.map(e => e.name).sort(), ['TOKEN', 'token'])
})

test('moving between session and remembered leaves exactly one copy', async () => {
  const p = await panel()
  const s = await p.vault.saveEntry({ name: 'KEY', kind: 'secret', remember: false, value: SECRET })
  await p.vault.saveEntry({ id: s.id, name: 'KEY', kind: 'secret', remember: true })
  assert.deepEqual(keysIn('session'), [])
  only('local', s.id)
  assert.equal((await p.vault.resolveEntry('KEY'))?.value, SECRET, 'metadata-only save keeps the value')
  await p.vault.saveEntry({ id: s.id, name: 'KEY', kind: 'secret', remember: false })
  assert.deepEqual(keysIn('local'), [])
  assert.equal((await p.vault.resolveEntry('KEY'))?.value, SECRET)
})

test('an entry keeps its kind; renaming moves the name', async () => {
  const p = await panel()
  const s = await p.vault.saveEntry({ name: 'OLD', kind: 'secret', remember: false, value: SECRET })
  await assert.rejects(p.vault.saveEntry({ id: s.id, name: 'OLD', kind: 'env', remember: false }), /keeps its kind/)
  await p.vault.saveEntry({ id: s.id, name: 'NEW', kind: 'secret', remember: false })
  assert.equal(await p.vault.resolveEntry('OLD'), null)
  assert.equal((await p.vault.resolveEntry('NEW'))?.value, SECRET)
})

test('a failed value write leaves the previous entry and value', async () => {
  const p = await panel()
  const s = await p.vault.saveEntry({ name: 'KEY', kind: 'secret', remember: true, value: 'old-value' })
  fake.fail('local', 'set', /^vault:/)
  await assert.rejects(p.vault.saveEntry({ id: s.id, name: 'RENAMED', kind: 'secret', remember: true, value: 'new-value' }))
  assert.equal((await p.vault.resolveEntry('KEY'))?.value, 'old-value', 'old value restored after the metadata write failed')
  assert.equal(await p.vault.resolveEntry('RENAMED'), null)
})

test('a failed move keeps the entry where it was, with no copy in the target area', async () => {
  const p = await panel()
  const s = await p.vault.saveEntry({ name: 'KEY', kind: 'secret', remember: false, value: SECRET })
  fake.fail('local', 'set', /^vault:/)
  await assert.rejects(p.vault.saveEntry({ id: s.id, name: 'KEY', kind: 'secret', remember: true }))
  assert.deepEqual(keysIn('local'), [])
  only('session', s.id)
})

test('a new entry that fails to save leaves nothing behind', async () => {
  const p = await panel()
  fake.fail('session', 'set', /^vault:/)
  await assert.rejects(p.vault.saveEntry({ name: 'KEY', kind: 'secret', remember: false, value: SECRET }))
  assert.deepEqual(keysIn('session'), [])
  assert.deepEqual(p.vault.entries.value, [])
})

test('removal stops the name resolving at once, even if the value cleanup fails', async () => {
  const p = await panel()
  const s = await p.vault.saveEntry({ name: 'KEY', kind: 'secret', remember: true, value: SECRET })
  fake.fail('local', 'remove', /^vaultval:/, Infinity)
  await p.vault.removeEntry(s.id)
  fake.clear()
  assert.equal(await p.vault.resolveEntry('KEY'), null)
  assert.deepEqual(p.vault.entries.value, [])
  assert.equal((await p.vault.envValue(s.id)), undefined)
  assert.ok(!(await p.vault.resolveEntry('KEY')), 'an orphan value is never resolved for typing')
  assert.deepEqual(await p.vault.secretValues(), [SECRET], 'but stays covered by redaction')
})

test('two panels see each other\'s entries, changes and removals', async () => {
  const a = await panel(), b = await panel()
  await a.vault.loadVault(); await b.vault.loadVault()
  const s = await a.vault.saveEntry({ name: 'SHARED', kind: 'env', remember: false, value: 'v1' })
  await settle(() => b.vault.entries.value.length === 1)
  assert.deepEqual(b.vault.entries.value.map(e => e.name), ['SHARED'])
  await b.vault.saveEntry({ id: s.id, name: 'SHARED', kind: 'env', remember: false, value: 'v2' })
  assert.equal((await a.vault.resolveEntry('SHARED'))?.value, 'v2', 'a reads the value fresh, never a stale copy')
  await b.vault.removeEntry(s.id)
  await settle(() => a.vault.entries.value.length === 0)
  assert.deepEqual(a.vault.entries.value, [])
  await assert.rejects(a.vault.saveEntry({ id: s.id, name: 'SHARED', kind: 'env', remember: false }), /removed in another window/)
})

test('secret values are listed for redaction; env values are not', async () => {
  const p = await panel()
  await p.vault.saveEntry({ name: 'S', kind: 'secret', remember: false, value: SECRET })
  await p.vault.saveEntry({ name: 'E', kind: 'env', remember: true, value: 'visible' })
  assert.deepEqual(await p.vault.secretValues(), [SECRET])
})

test('a replaced or removed secret stays covered for this browser session, in every panel', async () => {
  const a = await panel(), b = await panel()
  const s = await a.vault.saveEntry({ name: 'S', kind: 'secret', remember: true, value: 'first-value-1' })
  await a.vault.saveEntry({ id: s.id, name: 'S', kind: 'secret', remember: true, value: 'second-value-2' })
  assert.deepEqual((await b.vault.secretValues()).sort(), ['first-value-1', 'second-value-2'])
  await a.vault.removeEntry(s.id)
  assert.deepEqual((await b.vault.secretValues()).sort(), ['first-value-1', 'second-value-2'])
  assert.ok(!Object.values(fake.stores.local!).some(v => JSON.stringify(v).includes('first-value-1')), 'retired values are never written to local storage')
})

test('every save changes updatedAt, so approvals for the old value can be refused', async () => {
  const p = await panel()
  const s = await p.vault.saveEntry({ name: 'S', kind: 'secret', remember: false, value: SECRET })
  const t = await p.vault.saveEntry({ id: s.id, name: 'S', kind: 'secret', remember: false, value: 'changed-value' })
  assert.ok(t.updatedAt > s.updatedAt)
})

// --- Redaction and placeholders -------------------------------------------------------------------

test('scrubbing removes secrets in plain, JSON-escaped and URL-encoded form, keys included', async () => {
  const { redact: r } = await panel()
  const secret = 'p@ss word"7'
  const out = r.scrub({ text: `value ${secret}`, nested: [{ json: JSON.stringify({ v: secret }) }], url: `https://x.test/?q=${encodeURIComponent(secret)}`, [secret]: 1 }, [secret])
  const flat = JSON.stringify(out)
  assert.ok(!flat.includes(secret) && !flat.includes(encodeURIComponent(secret)) && !flat.includes(JSON.stringify(secret).slice(1, -1)), flat)
  assert.ok(flat.includes(r.MASK))
  assert.equal(r.scrubText('nothing here', [secret]), 'nothing here')
})

test('a saved chat, title, draft and branch never contain a secret, even one the user typed', async () => {
  const p = await panel()
  await p.vault.saveEntry({ name: 'PW', kind: 'secret', remember: false, value: SECRET })
  const m = [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: `my password is ${SECRET}` }] }] as never
  await p.history.saveChat('c1', m)
  await p.history.renameChat('c1', `title ${SECRET}`)
  await p.history.saveDraft('c1', `draft ${SECRET}`)
  await p.history.branchChat(m, `from ${SECRET}`, undefined, `again ${SECRET}`)
  const all = JSON.stringify(fake.stores.local)
  assert.ok(!all.includes(SECRET), 'nothing in local storage holds the secret')
  const md = p.history.chatToMarkdown('t', p.redact.scrub(m, await p.redact.currentSecrets()))
  assert.ok(!md.includes(SECRET))
})

test('placeholder grammar: a secret must be the whole text; env expands once inside text', async () => {
  const { input } = await panel()
  const ok = (t: string) => typeof input.parsePlaceholders(t) !== 'string'
  assert.ok(ok('{{vault:LOGIN_PASSWORD}}'))
  assert.ok(ok('Hello {{env:NAME}}, see {{env:BASE_URL}}/x'))
  assert.ok(!ok('pw: {{vault:LOGIN_PASSWORD}}'), 'secret with other text')
  assert.ok(!ok(' {{vault:LOGIN_PASSWORD}}'), 'secret with surrounding space')
  assert.ok(!ok('{{vault:bad-name}}'), 'bad name')
  assert.ok(!ok('{{vault:NAME}'), 'malformed')
  assert.ok(!ok('{{ env NAME }}'), 'malformed env')
  assert.ok(ok('plain text with {braces} and vault words'))
  assert.match(input.validateAction({ tabId: 1, url: 'https://a.test', ref: 1, action: 'type', text: 'x {{vault:A}}' }) ?? '', /whole text/)
})

test('typing rules: password fields take only a secret; payment and OTP fields take nothing', async () => {
  const { input } = await panel()
  const pw = { password: true, plain: true }, text = { plain: true }, rich = { plain: false }, pay = { blocked: 'a payment or one-time-code field', password: true, plain: true }
  assert.equal(input.typingRefusal(pw, '{{vault:PW}}'), null)
  assert.match(input.typingRefusal(pw, 'hunter2')!, /Only a vault secret/)
  assert.match(input.typingRefusal(pw, '{{env:PW}}')!, /Only a vault secret/)
  assert.equal(input.typingRefusal(text, '{{vault:API_KEY}}'), null, 'an API key field is a plain text field')
  assert.equal(input.typingRefusal(text, 'ordinary {{env:A}}'), null)
  assert.match(input.typingRefusal(rich, '{{vault:PW}}')!, /password field or a plain text field/)
  assert.match(input.typingRefusal(pay, '{{vault:PW}}')!, /never allowed/)
  assert.match(input.typingRefusal(pay, '4111')!, /never allowed/)
})

test('resolving: by kind, once, and refusals name the entry, never its value', async () => {
  const p = await panel()
  await p.vault.saveEntry({ name: 'PW', kind: 'secret', remember: false, value: SECRET })
  await p.vault.saveEntry({ name: 'HOST', kind: 'env', remember: false, value: '{{env:PW}}' })
  const s = await p.input.resolveText('{{vault:PW}}')
  assert.equal(s.secret, true); assert.equal(s.text, SECRET)
  const e = await p.input.resolveText('at {{env:HOST}}!')
  assert.equal(e.text, 'at {{env:PW}}!', 'an env value is not expanded again')
  for (const [text, why] of [['{{env:PW}}', /is a Secret/], ['{{vault:HOST}}', /is an Env entry/], ['{{vault:NOPE}}', /no vault entry named NOPE/], [`{{env:HOST}}${'x'.repeat(4995)}`, /too long/]] as const) {
    await assert.rejects(p.input.resolveText(text), (err: Error) => why.test(err.message) && !err.message.includes(SECRET))
  }
})

// --- Moves, concurrency and lifecycle --------------------------------------------------------------

const where_ = (id: string) => ({
  local: [recordsIn('local', id) === 1, recordsIn('local', id) === 1],
  session: [recordsIn('session', id) === 1, recordsIn('session', id) === 1]
})

for (const [from, to] of [[false, true], [true, false]] as const) {
  const name = `${from ? 'remembered' : 'session'} → ${to ? 'remembered' : 'session'}`
  test(`move ${name}: metadata and value land together by id, the other area is cleared`, async () => {
    const p = await panel()
    const other = await p.vault.saveEntry({ name: 'OTHER', kind: 'env', remember: from, value: 'stays' })
    const s = await p.vault.saveEntry({ name: 'KEY', kind: 'secret', remember: from, value: SECRET })
    await p.vault.saveEntry({ id: s.id, name: 'KEY', kind: 'secret', remember: to })
    const at = where_(s.id)
    assert.deepEqual(to ? at.local : at.session, [true, true])
    assert.deepEqual(to ? at.session : at.local, [false, false])
    assert.deepEqual(from ? where_(other.id).local : where_(other.id).session, [true, true], 'other entries untouched')
    assert.equal((await p.vault.resolveEntry('KEY'))?.value, SECRET)
  })

  if (to) test(`move ${name}: a failed cleanup of the old session copy still resolves to the moved entry, and the next save clears it`, async () => {
    const p = await panel()
    const s = await p.vault.saveEntry({ name: 'KEY', kind: 'secret', remember: from, value: SECRET })
    fake.fail('session', 'remove', /^vault/, Infinity)
    const moved = await p.vault.saveEntry({ id: s.id, name: 'MOVED', kind: 'secret', remember: to })
    assert.equal(p.vault.entries.value.find(e => e.id === s.id)?.remember, true, 'the newer copy wins')
    assert.equal((await p.vault.resolveEntry('MOVED'))?.entry.updatedAt, moved.updatedAt)
    assert.equal(await p.vault.resolveEntry('KEY'), null, 'the stale name does not resolve')
    fake.clear()
    await p.vault.saveEntry({ id: s.id, name: 'MOVED', kind: 'secret', remember: to })
    assert.equal(recordsIn('session', s.id), 0, 'the next save clears the stale copy')
    assert.equal(recordsIn('local', s.id), 1)
  })

  test(`move ${name}: a failed write in the target area leaves the entry where it was`, async () => {
    const p = await panel()
    const s = await p.vault.saveEntry({ name: 'KEY', kind: 'secret', remember: from, value: SECRET })
    fake.fail(to ? 'local' : 'session', 'set', /^vault:/)
    await assert.rejects(p.vault.saveEntry({ id: s.id, name: 'KEY', kind: 'secret', remember: to }))
    const at = where_(s.id)
    assert.deepEqual(from ? at.local : at.session, [true, true])
    assert.deepEqual(from ? at.session : at.local, [false, false])
    assert.equal((await p.vault.resolveEntry('KEY'))?.value, SECRET)
  })
}

test('remembered → session with a failed local cleanup is refused, and a restart brings back the remembered entry as it was', async () => {
  const p = await panel()
  const s = await p.vault.saveEntry({ name: 'KEY', kind: 'secret', remember: true, value: SECRET })
  fake.fail('local', 'remove', /^vault/, Infinity)
  await assert.rejects(p.vault.saveEntry({ id: s.id, name: 'KEY', kind: 'secret', remember: false }), /still remembered/)
  assert.equal(p.vault.entries.value.find(e => e.id === s.id)?.remember, true, 'still listed as remembered, not session only')
  assert.equal(recordsIn('session', s.id), 0, 'the session copy is withdrawn')
  fake.clear()
  const after = await restart()
  await after.vault.loadVault()
  assert.deepEqual(after.vault.entries.value.map(e => [e.name, e.remember]), [['KEY', true]], 'after a restart: the one remembered entry, as the user was told')
  // Retried once cleanup works: session only, and a restart leaves nothing.
  await after.vault.saveEntry({ id: s.id, name: 'KEY', kind: 'secret', remember: false })
  assert.equal(recordsIn('local', s.id), 0)
  const later = await restart()
  await later.vault.loadVault()
  assert.deepEqual(later.vault.entries.value, [], 'nothing reactivates after the restart')
  assert.deepEqual(keysIn('local'), [])
})

test('remembered → session when both the cleanup and the undo fail: listed with the warning, and the older remembered copy is what a restart shows', async () => {
  const p = await panel()
  const s = await p.vault.saveEntry({ name: 'KEY', kind: 'env', remember: true, value: 'old' })
  fake.fail('local', 'remove', /^vault/, Infinity)
  fake.fail('session', 'remove', /^vault/, Infinity)
  await assert.rejects(p.vault.saveEntry({ id: s.id, name: 'KEY', kind: 'env', remember: false, value: 'new' }), /still remembered/)
  const e = p.vault.entries.value.find(x => x.id === s.id)!
  assert.ok(e.lingering && !e.remember, 'shown as session only with an older copy on this device')
  fake.clear()
  const after = await restart()
  await after.vault.loadVault()
  assert.equal(await after.vault.envValue(s.id), 'old', 'the restart shows the older remembered copy, which the list warned about')
})

test('opposite moves in two panels: a held cleanup from the older move never removes the newer save', async () => {
  const a = await panel(), b = await panel()
  const s = await a.vault.saveEntry({ name: 'KEY', kind: 'secret', remember: true, value: SECRET })
  await b.vault.loadVault()
  // A moves to session; its cleanup of the local record is held.
  const gate = fake.hold('local', 'remove', /^vault/)
  const moveA = a.vault.saveEntry({ id: s.id, name: 'KEY', kind: 'secret', remember: false })
  await gate.reached
  // B saves it back to local meanwhile.
  await b.vault.loadVault()
  const saveB = await b.vault.saveEntry({ id: s.id, name: 'KEY', kind: 'secret', remember: true })
  gate.open()
  await moveA.catch(() => {})
  for (const p of [a, b]) await p.vault.loadVault()
  const e = b.vault.entries.value.find(x => x.id === s.id)
  assert.ok(e, 'the entry still exists')
  assert.equal(e!.rev, saveB.rev, 'the newest save is the current one')
  assert.equal(e!.remember, true)
  assert.equal((await b.vault.resolveEntry('KEY'))?.value, SECRET)
  assert.equal(recordsIn('local', s.id), 1, 'B\'s record is intact')
  const after = await restart()
  await after.vault.loadVault()
  assert.equal((await after.vault.resolveEntry('KEY'))?.value, SECRET, 'and it survives a restart')
})

test('opposite moves in two panels, the other way: B moves to session while A\'s move to local is cleaning up', async () => {
  const a = await panel(), b = await panel()
  const s = await a.vault.saveEntry({ name: 'KEY', kind: 'env', remember: false, value: 'v' })
  const gate = fake.hold('session', 'remove', /^vault/)
  const moveA = a.vault.saveEntry({ id: s.id, name: 'KEY', kind: 'env', remember: true })
  await gate.reached
  await b.vault.loadVault()
  const saveB = await b.vault.saveEntry({ id: s.id, name: 'KEY', kind: 'env', remember: false })
  gate.open()
  await moveA
  await b.vault.loadVault()
  const e = b.vault.entries.value.find(x => x.id === s.id)
  assert.ok(e && e.rev === saveB.rev && !e.remember, JSON.stringify(e))
  assert.equal(await b.vault.envValue(s.id), 'v')
  assert.equal(recordsIn('local', s.id), 0, 'no remembered copy is left to reactivate')
})

test('a removal with a failed cleanup is reported, and nothing older comes back after a restart', async () => {
  const p = await panel()
  const s = await p.vault.saveEntry({ name: 'KEY', kind: 'secret', remember: true, value: SECRET })
  fake.fail('local', 'remove', /^vault:/, Infinity)
  await assert.rejects(p.vault.removeEntry(s.id), /could not be removed/)
  fake.clear()
  await p.vault.removeEntry(s.id)
  const after = await restart()
  await after.vault.loadVault()
  assert.deepEqual(after.vault.entries.value, [])
  assert.deepEqual(keysIn('local'), [])
})

test('records written before revisions (vault:<id>) still load, and the next save replaces them', async () => {
  fake.stores.local!['vault:old1'] = { id: 'old1', name: 'LEGACY', kind: 'env', remember: true, updatedAt: 1 }
  fake.stores.local!['vaultval:old1'] = 'legacy-value'
  const p = await panel()
  await p.vault.loadVault()
  assert.equal(await p.vault.envValue('old1'), 'legacy-value')
  await p.vault.saveEntry({ id: 'old1', name: 'LEGACY', kind: 'env', remember: true })
  assert.ok(!('vault:old1' in fake.stores.local!) && !('vaultval:old1' in fake.stores.local!), 'the unversioned record is removed')
  assert.equal(await p.vault.envValue('old1'), 'legacy-value')
})

test('the same name added in two panels at once is never typed, and both show as duplicates', async () => {
  const a = await panel(), b = await panel()
  await a.vault.loadVault(); await b.vault.loadVault()
  const gate = fake.hold('session', 'set', /^vaultval:/)
  const first = a.vault.saveEntry({ name: 'DUP', kind: 'secret', remember: false, value: 'value-from-a' })
  await gate.reached
  await b.vault.saveEntry({ name: 'DUP', kind: 'secret', remember: false, value: 'value-from-b' })
  gate.open()
  await first
  await a.vault.loadVault()
  await assert.rejects(a.vault.resolveEntry('DUP'), (e: Error) => /two vault entries named DUP/.test(e.message) && !/value-from/.test(e.message))
  assert.deepEqual([...a.vault.duplicates()], ['DUP'])
  await assert.rejects(a.input.resolveText('{{vault:DUP}}'), /two vault entries/)
})

test('two panels editing one entry at once: the later save wins whole, never a mix', async () => {
  const a = await panel(), b = await panel()
  const s = await a.vault.saveEntry({ name: 'E', kind: 'env', remember: false, value: 'v0' })
  await b.vault.loadVault()
  const gate = fake.hold('session', 'set', /^vault:/)
  const slow = a.vault.saveEntry({ id: s.id, name: 'E_A', kind: 'env', remember: false, value: 'from-a' })
  await gate.reached
  await b.vault.saveEntry({ id: s.id, name: 'E_B', kind: 'env', remember: false, value: 'from-b' })
  gate.open()
  await slow
  await b.vault.loadVault()
  const e = b.vault.entries.value.find(x => x.id === s.id)!
  const v = await b.vault.envValue(s.id)
  assert.ok((e.name === 'E_A' && v === 'from-a') || (e.name === 'E_B' && v === 'from-b'), `${e.name}=${v}`)
})

test('replacing a secret: the new value is typed, the old one is still scrubbed', async () => {
  const p = await panel()
  const s = await p.vault.saveEntry({ name: 'PW', kind: 'secret', remember: true, value: 'old-secret-1' })
  await p.vault.saveEntry({ id: s.id, name: 'PW', kind: 'secret', remember: true, value: 'new-secret-2' })
  assert.equal((await p.input.resolveText('{{vault:PW}}')).text, 'new-secret-2')
  const out = p.redact.scrubText('page shows old-secret-1 and new-secret-2', await p.redact.currentSecrets())
  assert.ok(!out.includes('old-secret-1') && !out.includes('new-secret-2'), out)
})

test('a removed secret is never typed again but stays scrubbed, in another panel too', async () => {
  const a = await panel(), b = await panel()
  const s = await a.vault.saveEntry({ name: 'PW', kind: 'secret', remember: false, value: 'gone-secret-3' })
  await a.vault.removeEntry(s.id)
  await assert.rejects(b.input.resolveText('{{vault:PW}}'), /no vault entry named PW/)
  assert.ok(!b.redact.scrubText('echo gone-secret-3', await b.redact.currentSecrets()).includes('gone-secret-3'))
})

test('a stale approval: an entry changed after the action was let through is refused', async () => {
  const p = await panel()
  const s = await p.vault.saveEntry({ name: 'PW', kind: 'secret', remember: false, value: SECRET })
  const approvedAt = Date.now()
  await new Promise(r => setTimeout(r, 5))
  await p.vault.saveEntry({ id: s.id, name: 'PW', kind: 'secret', remember: false, value: 'changed-after' })
  const resolved = await p.input.resolveText('{{vault:PW}}')
  assert.ok(resolved.used.some(e => e.updatedAt > approvedAt), 'act() refuses when an entry used is newer than the approval')
})

test('an address that held a secret becomes a reference that maps back exactly', async () => {
  const { redact } = await panel()
  const url = `https://site.test/keys?k=${encodeURIComponent(SECRET)}`
  const shown = redact.scrubText(`now on ${url} ok`, [SECRET])
  assert.ok(!shown.includes(SECRET) && !shown.includes(encodeURIComponent(SECRET)))
  const ref = shown.match(/https:\/\/redacted\.invalid\/page\/[\w-]+/)?.[0]
  assert.ok(ref, shown)
  assert.equal(redact.exactUrl(ref!), url, 'the exact destination is kept for validation')
  assert.equal(redact.exactUrl('https://redacted.invalid/page/unknown'), 'https://redacted.invalid/page/unknown', 'an unknown reference matches no page')
  assert.equal(redact.scrubText(url, [SECRET]), ref, 'the same address gets the same reference')
})

// --- Redaction retention ---------------------------------------------------------------------------

test('retention at capacity: a new value is always kept, past 50 and past the cap; the oldest go first', async () => {
  const p = await panel()
  const many = Array.from({ length: p.vault.MAX_RETIRED }, (_, i) => `synthetic-old-${i}`)
  await p.vault.retainForRedaction(many)
  await p.vault.retainForRedaction(['synthetic-after-full'])
  const kept = await p.vault.secretValues()
  assert.ok(kept.includes('synthetic-after-full'), 'a value retired when the list is full is kept')
  assert.equal(kept.length, p.vault.MAX_RETIRED, 'bounded')
  assert.ok(!kept.includes('synthetic-old-0') && kept.includes('synthetic-old-1'), 'only the oldest was dropped')
  // The 51st value specifically (the old bug compared lengths at 50).
  const q = await panel()
  fake.stores.session = {}
  await q.vault.retainForRedaction(Array.from({ length: 50 }, (_, i) => `synthetic-fifty-${i}`))
  await q.vault.retainForRedaction(['synthetic-fifty-first'])
  assert.ok((await q.vault.secretValues()).includes('synthetic-fifty-first'))
})

test('retention: two panels replacing secrets at once both keep their old values', async () => {
  const a = await panel(), b = await panel()
  const x = await a.vault.saveEntry({ name: 'X', kind: 'secret', remember: false, value: 'synthetic-x-old' })
  const y = await a.vault.saveEntry({ name: 'Y', kind: 'secret', remember: false, value: 'synthetic-y-old' })
  await b.vault.loadVault()
  const gate = fake.hold('session', 'set', /^vaultretired:/)
  const first = a.vault.saveEntry({ id: x.id, name: 'X', kind: 'secret', remember: false, value: 'synthetic-x-new' })
  await gate.reached
  await b.vault.saveEntry({ id: y.id, name: 'Y', kind: 'secret', remember: false, value: 'synthetic-y-new' })
  gate.open()
  await first
  const all = await b.vault.secretValues()
  for (const v of ['synthetic-x-old', 'synthetic-y-old', 'synthetic-x-new', 'synthetic-y-new']) assert.ok(all.includes(v), v)
})

test('retention: locking keeps remembered values masked in every panel, and replacing after unlock keeps both', async () => {
  const a = await panel(), b = await panel()
  const to = await a.lock.createConfig('synthetic pass', 0, 1000)
  await a.protect.convert(null, to)
  const s = await a.vault.saveEntry({ name: 'PW', kind: 'secret', remember: true, value: 'synthetic-remembered' })
  await a.unlock.lockNow()
  assert.ok((await b.redact.currentSecrets()).includes('synthetic-remembered'), 'another panel still masks it while locked')
  assert.ok(!b.redact.scrubText('page: synthetic-remembered', await b.redact.currentSecrets()).includes('synthetic-remembered'))
  await b.unlock.unlock('synthetic pass')
  await b.vault.saveEntry({ id: s.id, name: 'PW', kind: 'secret', remember: true, value: 'synthetic-replaced' })
  const all = await a.redact.currentSecrets()
  assert.ok(all.includes('synthetic-remembered') && all.includes('synthetic-replaced'))
  assert.ok(!JSON.stringify(fake.stores.local).includes('synthetic-remembered'), 'retained values never reach local storage')
})
