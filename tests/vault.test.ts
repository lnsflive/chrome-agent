// The vault store over the real module and an in-memory chrome.storage: where entries live, what
// survives a failed write, and two panels seeing the same entries. Values are synthetic markers.
import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { installFakeChrome } from './fake-chrome.ts'
import { panel } from './panels.ts'

let fake: ReturnType<typeof installFakeChrome>
beforeEach(() => { fake = installFakeChrome() })

const SECRET = 'synthetic-secret-7Q2'
const keysIn = (a: 'local' | 'session') => Object.keys(fake.stores[a]!).filter(k => /^vault(val)?:/.test(k)).sort()
const settle = async (until: () => boolean) => { for (let i = 0; i < 50 && !until(); i++) await new Promise(r => setTimeout(r, 0)) }

test('a new entry is session-only by default and remembered ones go to local storage only', async () => {
  const p = await panel()
  const s = await p.vault.saveEntry({ name: 'LOGIN_PASSWORD', kind: 'secret', remember: false, value: SECRET })
  assert.deepEqual(keysIn('session'), [`vault:${s.id}`, `vaultval:${s.id}`])
  assert.deepEqual(keysIn('local'), [])
  const e = await p.vault.saveEntry({ name: 'BASE_URL', kind: 'env', remember: true, value: ' https://example.test ' })
  assert.deepEqual(keysIn('local'), [`vault:${e.id}`, `vaultval:${e.id}`])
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
  assert.deepEqual(keysIn('local'), [`vault:${s.id}`, `vaultval:${s.id}`])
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
  assert.deepEqual(keysIn('session'), [`vault:${s.id}`, `vaultval:${s.id}`])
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
  local: ['vault:', 'vaultval:'].map(p => `${p}${id}` in fake.stores.local!),
  session: ['vault:', 'vaultval:'].map(p => `${p}${id}` in fake.stores.session!)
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

  test(`move ${name}: a failed cleanup of the old copy still resolves to the moved entry, and the next save clears it`, async () => {
    const p = await panel()
    const s = await p.vault.saveEntry({ name: 'KEY', kind: 'secret', remember: from, value: SECRET })
    fake.fail(from ? 'local' : 'session', 'remove', /^vault/, Infinity)
    const moved = await p.vault.saveEntry({ id: s.id, name: 'MOVED', kind: 'secret', remember: to })
    assert.equal(p.vault.entries.value.find(e => e.id === s.id)?.remember, to, 'the newer copy wins')
    assert.equal((await p.vault.resolveEntry('MOVED'))?.entry.updatedAt, moved.updatedAt)
    assert.equal(await p.vault.resolveEntry('KEY'), null, 'the stale name does not resolve')
    fake.clear()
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
