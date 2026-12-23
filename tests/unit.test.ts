// Pure-logic tests. Run with: pnpm test
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isChatModel, normalizeBaseUrl } from '../src/lib/settings.ts'
import { withTabNotes } from '../src/lib/agent.ts'
import { titleFrom } from '../src/lib/history.ts'
import { canRead } from '../src/lib/tabs.ts'

test('gateway modes decide chat models', () => {
  assert.equal(isChatModel({ id: 'claude-sonnet-5.5', mode: 'chat' }), true)
  assert.equal(isChatModel({ id: 'gpt-6-sol', mode: 'responses' }), true)
  assert.equal(isChatModel({ id: 'Qwen3-Embedding', mode: 'embedding' }), false)
  assert.equal(isChatModel({ id: 'Qwen3-Embedding', mode: null }), false)
})

test('plain OpenAI ids are filtered by name', () => {
  for (const id of ['gpt-6.1-sol', 'gpt-4o-mini', 'o4-mini']) assert.equal(isChatModel({ id }), true, id)
  for (const id of ['text-embedding-3-large', 'whisper-1', 'tts-1', 'dall-e-3', 'gpt-image-1', 'omni-moderation-latest', 'gpt-4o-realtime-preview'])
    assert.equal(isChatModel({ id }), false, id)
})

test('base URL is normalized', () => {
  assert.equal(normalizeBaseUrl(' https://api.openai.com/v1/ '), 'https://api.openai.com/v1')
  assert.equal(normalizeBaseUrl('https://gw/v1/chat/completions'), 'https://gw/v1')
  assert.equal(normalizeBaseUrl('https://gw/v1/models'), 'https://gw/v1')
})

test('attached tabs become a note only for the model', () => {
  const tab = { id: 7, windowId: 1, title: 'Invoice 7731', url: 'https://x/inv', active: false }
  const messages = [
    { id: '1', role: 'user' as const, parts: [{ type: 'text' as const, text: 'total?' }], metadata: { tabs: [tab] } },
    { id: '2', role: 'assistant' as const, parts: [{ type: 'text' as const, text: '$4,210.55' }] },
    { id: '3', role: 'user' as const, parts: [{ type: 'text' as const, text: 'due date?' }] }
  ]
  const out = withTabNotes(messages)
  assert.equal(out[0]!.parts.length, 2)
  assert.match((out[0]!.parts[1] as { text: string }).text, /\[7\] Invoice 7731 — https:\/\/x\/inv/)
  assert.equal(out[1], messages[1])
  assert.equal(out[2], messages[2])
  assert.equal(messages[0]!.parts.length, 1, 'input is not mutated')
})

test('chat title comes from the first user message', () => {
  assert.equal(titleFrom([{ id: '1', role: 'user', parts: [{ type: 'text', text: '  Summarize\n this page ' }] }]), 'Summarize this page')
  assert.equal(titleFrom([]), 'New chat')
})

test('restricted pages are not readable', () => {
  for (const url of ['chrome://settings', 'chrome-extension://abc/x.html', 'https://chromewebstore.google.com/detail/x', 'about:blank', ''])
    assert.equal(canRead(url), false, url)
  assert.equal(canRead('https://example.com'), true)
})

test('page permissions are per site, and per file for pages without an origin', async () => {
  const { pageToolKey } = await import('../src/lib/permissions.ts')
  assert.equal(pageToolKey('https://shop.example/a?x#y', 'add'), pageToolKey('https://shop.example/b', 'add'))
  assert.notEqual(pageToolKey('file:///home/a.html', 'add'), pageToolKey('file:///home/b.html', 'add'))
  assert.equal(pageToolKey('file:///home/a.html#top', 'add'), 'page file:///home/a.html add')
})

test('page input actions are checked before the card and again before they run', async () => {
  const { validateAction, samePage } = await import('../src/lib/input.ts')
  const base = { tabId: 3, url: 'https://chat.example/room', ref: 2 }
  assert.equal(validateAction({ ...base, action: 'click' }), null)
  assert.equal(validateAction({ ...base, action: 'type', text: 'hello' }), null)
  assert.equal(validateAction({ ...base, action: 'press', key: 'Enter' }), null)
  assert.match(validateAction({ ...base, action: 'type' })!, /text is required/)
  assert.match(validateAction({ ...base, action: 'type', text: 'x'.repeat(5001) })!, /too long/)
  assert.match(validateAction({ ...base, action: 'press', key: 'F12' })!, /key must be one of/)
  assert.match(validateAction({ ...base, action: 'drag' as never })!, /click, type or press/)
  assert.match(validateAction({ ...base, ref: 0, action: 'click' })!, /ref is required/)
  assert.match(validateAction({ tabId: 3, ref: 2, action: 'click' })!, /url is required/)
  assert.equal(samePage('https://chat.example/room#m1', 'https://chat.example/room'), true)
  assert.equal(samePage('https://chat.example/room?x', 'https://chat.example/room'), false)
})

test('auto mode pauses on sending, deleting and paying', async () => {
  const { inputRisk, riskyName, toolRisk } = await import('../src/lib/permissions.ts')
  assert.equal(riskyName('add_to_cart'), null)
  assert.equal(riskyName('deleteNote'), 'delete')
  assert.equal(riskyName('Clear history'), 'clear')
  assert.equal(riskyName('Search'), null)
  assert.equal(toolRisk('add_note'), null)
  assert.equal(toolRisk('archive', { destructiveHint: true }), 'the tool says it is destructive')
  const field = { name: 'Search', tag: 'input', type: 'text' }
  assert.equal(inputRisk({ action: 'type', element: field }), null)
  assert.match(inputRisk({ action: 'type', submit: true, element: field })!, /Enter/)
  assert.match(inputRisk({ action: 'press', key: 'Enter', element: field })!, /Enter/)
  assert.equal(inputRisk({ action: 'press', key: 'Tab', element: field }), null)
  assert.equal(inputRisk({ action: 'click', element: { name: 'Next page', tag: 'a' } }), null)
  assert.match(inputRisk({ action: 'click', element: { name: 'Pay now', tag: 'button' } })!, /pay/)
  assert.match(inputRisk({ action: 'click', element: { name: 'Go', tag: 'input', type: 'submit' } })!, /submits/)
  assert.match(inputRisk({ action: 'click', element: null })!, /could not be checked/)
})

test('save failures: only capacity errors read as storage full', async () => {
  const { storageFull } = await import('../src/lib/saves.ts')
  assert.equal(storageFull(new Error('QUOTA_BYTES quota exceeded')), true)
  assert.equal(storageFull('QuotaExceededError'), true)
  assert.equal(storageFull(new Error('IO error: No space left on device')), true)
  assert.equal(storageFull(new Error('IO error: disk read-only')), false)
  assert.equal(storageFull(new Error('Extension context invalidated')), false)
})

test('save failures: only the latest write of a record decides its warning', async () => {
  const { failures, track } = await import('../src/lib/saves.ts')
  let release!: () => void
  const slowFail = track('chat:a', { kind: 'chat', label: 'Chat' }, () => new Promise((_, no) => { release = () => no(new Error('quota')) }))
  await track('chat:a', { kind: 'chat', label: 'Chat' }, async () => {})
  release()
  await slowFail
  assert.equal(failures.has('chat:a'), false, 'an older failing write must not raise a warning after a newer success')
  let broken = true
  await track('draft:a', { kind: 'draft', label: 'Draft' }, async () => { if (broken) throw new Error('quota') })
  await track('chat:a', { kind: 'chat', label: 'Chat' }, async () => {})
  assert.equal(failures.has('draft:a'), true, 'a chat save must not clear a draft warning')
  assert.equal(await failures.get('draft:a')!.retry(), false, 'retry while still failing keeps the warning')
  assert.equal(failures.has('draft:a'), true)
  broken = false
  assert.equal(await failures.get('draft:a')!.retry(), true)
  assert.equal(failures.has('draft:a'), false)
})

test('save queue runs writes in order and survives a failing one', async () => {
  const { exclusive } = await import('../src/lib/saves.ts')
  const order: number[] = []
  const a = exclusive(async () => { await new Promise(r => setTimeout(r, 20)); order.push(1) })
  const b = exclusive(async () => { order.push(2); throw new Error('x') }).catch(() => {})
  const c = exclusive(async () => { order.push(3) })
  await Promise.all([a, b, c])
  assert.deepEqual(order, [1, 2, 3])
})
