// Acting on a page for the model: list what can be clicked or typed into, then click, type or press
// a key on one of them. Every action waits for the user's Run on a card that shows the element as the
// page itself describes it, the tab and its address, and the exact text. The functions that run inside
// the page are self-contained because chrome.scripting serializes them.
import { canRead } from './tabs.ts'
import { resolveEntry, type VaultEntry } from './vault.ts'
import { exactUrl } from './redact.ts'

export interface PageElement {
  ref: number
  role: string
  name: string
  value?: string
  // Why typing is refused here (a payment or one-time-code field), if it is.
  blocked?: string
  // A password field: only a vault secret ({{vault:NAME}}) can be typed into it.
  password?: boolean
}

export interface InputAction {
  tabId: number
  url: string
  ref: number
  action: 'click' | 'type' | 'press'
  text?: string
  key?: string
  submit?: boolean
}

export const KEYS = ['Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', ' '] as const

// Vault placeholders in typed text. {{vault:NAME}} types a secret and must be the whole text;
// {{env:NAME}} types an Env value and can sit inside other text. Anything else that starts like a
// placeholder is refused rather than typed literally, so a typo never sends half a token to a site.
const TOKEN = /\{\{\s*(vault|env)\s*:\s*([^}]*?)\s*\}\}/g
const LOOSE = /\{\{\s*(vault|env)\b|\b(vault|env)\s*:\s*[A-Za-z_][A-Za-z0-9_]*\s*\}\}/i
export interface Placeholders { secret?: string, env: string[] }
export function parsePlaceholders(text: string): Placeholders | string {
  const found = [...text.matchAll(TOKEN)]
  const env: string[] = []
  let secret: string | undefined
  for (const m of found) {
    const [whole, kind, name] = m
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name!)) return `"${whole}" is not a valid placeholder: names use letters, digits and underscores.`
    if (kind === 'vault') {
      if (whole.trim() !== text.trim() || text !== whole) return `{{vault:${name}}} must be the whole text: a secret cannot be combined with other text.`
      secret = name
    } else env.push(name!)
  }
  if (LOOSE.test(text.replace(TOKEN, ''))) return 'The text has a malformed vault placeholder. Use {{vault:NAME}} or {{env:NAME}} exactly.'
  return { secret, env }
}

// Why this text may not be typed into this field, or null. The same rule disables Run on the card,
// makes Auto ask, and is enforced again when the action runs (with the field as it is then).
export function typingRefusal(el: { blocked?: string, password?: boolean, plain?: boolean } | null | undefined, text: string): string | null {
  const p = parsePlaceholders(text)
  if (typeof p === 'string') return p
  if (!el) return null
  if (el.blocked) return `This is ${el.blocked}; typing into it is never allowed.`
  if (el.password && !p.secret) return 'Only a vault secret can be typed into a password field: use {{vault:NAME}}.'
  if (p.secret && el.plain === false) return 'A vault secret can only be typed into a password field or a plain text field.'
  return null
}

// What the model may ask for. Checked before the card is shown and again before anything runs.
export function validateAction(a: Partial<InputAction>): string | null {
  if (!Number.isInteger(a.tabId)) return 'tabId is required.'
  if (typeof a.url !== 'string' || !a.url) return 'url is required: the page address read_tab returned.'
  if (!Number.isInteger(a.ref) || (a.ref ?? 0) < 1) return 'ref is required: an element number from read_tab.'
  if (a.action === 'type') {
    if (typeof a.text !== 'string') return 'text is required to type.'
    if (a.text.length > 5000) return 'text is too long (5000 characters at most).'
    const p = parsePlaceholders(a.text)
    if (typeof p === 'string') return p
  } else if (a.action === 'press') {
    if (!KEYS.includes(a.key as typeof KEYS[number])) return `key must be one of: ${KEYS.map(k => k === ' ' ? 'Space' : k).join(', ')}.`
  } else if (a.action !== 'click') return 'action must be click, type or press.'
  return null
}

// An action is bound to the page it was confirmed for: the same address, ignoring the fragment.
export const samePage = (a: string, b: string) => a.split('#')[0] === b.split('#')[0]

// Runs inside the page: number every visible control, link and field, and remember the numbers on
// the elements so a later action finds the same one. Numbers restart each time the page is read.
export function indexPage(limit: number): PageElement[] {
  const ATTR = 'data-chrome-agent-ref'
  document.querySelectorAll(`[${ATTR}]`).forEach(el => el.removeAttribute(ATTR))
  const selector = 'a[href], button, input:not([type=hidden]), textarea, select, summary, [contenteditable=""], [contenteditable="true"], [role=button], [role=link], [role=checkbox], [role=radio], [role=switch], [role=tab], [role=menuitem], [role=option], [role=textbox], [role=combobox], [role=searchbox]'
  const visible = (el: Element) => {
    const r = el.getBoundingClientRect()
    if (r.width < 1 || r.height < 1) return false
    const s = getComputedStyle(el)
    return s.visibility !== 'hidden' && s.display !== 'none' && !(el as HTMLElement).closest('[inert], [aria-hidden="true"]')
  }
  // Payment and one-time-code fields are refused for any text, also when they are password fields.
  const sensitive = (el: Element) => {
    const input = el as HTMLInputElement
    const auto = (input.getAttribute('autocomplete') ?? '').toLowerCase()
    const hint = `${input.name ?? ''} ${input.id ?? ''} ${input.getAttribute('aria-label') ?? ''}`.toLowerCase()
    if (/^cc-|one-time-code/.test(auto) || /card.?number|cvc|cvv|security.?code/.test(hint)) return 'a payment or one-time-code field'
    return undefined
  }
  // A password field, also one revealed as text by the page's eye button (it keeps its
  // autocomplete hint). Its value is never returned.
  const isPassword = (el: Element) => {
    const input = el as HTMLInputElement
    return input.tagName === 'INPUT' && (input.type === 'password' || /password/.test((input.getAttribute('autocomplete') ?? '').toLowerCase()) || input.hasAttribute('data-chrome-agent-secret'))
  }
  const roleOf = (el: Element) => {
    const explicit = el.getAttribute('role')
    if (explicit) return explicit
    const tag = el.tagName.toLowerCase()
    if (tag === 'a') return 'link'
    if (tag === 'button' || tag === 'summary') return 'button'
    if (tag === 'select') return 'combobox'
    if (tag === 'textarea' || (el as HTMLElement).isContentEditable) return 'textbox'
    if (tag === 'input') {
      const type = (el as HTMLInputElement).type
      if (['button', 'submit', 'reset', 'image'].includes(type)) return 'button'
      if (type === 'checkbox' || type === 'radio') return type
      return type === 'search' ? 'searchbox' : 'textbox'
    }
    return tag
  }
  // A field's own value is never its name (only a button's caption is), so a typed value never
  // becomes the description of the field it was typed into.
  const nameOf = (el: Element) => {
    const h = el as HTMLElement & { labels?: NodeListOf<HTMLLabelElement>, placeholder?: string, value?: string, alt?: string }
    const labelled = el.getAttribute('aria-labelledby')?.split(/\s+/).map(id => document.getElementById(id)?.innerText ?? '').join(' ')
    const text = labelled || el.getAttribute('aria-label') || [...(h.labels ?? [])].map(l => l.innerText).join(' ') ||
      (h.tagName === 'INPUT' && ['button', 'submit', 'reset'].includes((h as HTMLInputElement).type) ? h.value : '') ||
      (h.tagName === 'INPUT' || h.tagName === 'TEXTAREA' ? '' : h.innerText) || h.placeholder || el.getAttribute('title') || h.alt || el.getAttribute('name') || ''
    return text.replace(/\s+/g, ' ').trim().slice(0, 100)
  }
  const out: PageElement[] = []
  for (const el of document.querySelectorAll(selector)) {
    if (out.length >= limit) break
    if (!visible(el) || (el as HTMLButtonElement).disabled) continue
    const ref = out.length + 1
    el.setAttribute(ATTR, String(ref))
    const role = roleOf(el)
    const item: PageElement = { ref, role, name: nameOf(el) }
    const blocked = sensitive(el)
    if (blocked) item.blocked = blocked
    else if (isPassword(el)) item.password = true
    else if (el.hasAttribute('data-chrome-agent-secret')) { /* holds a vault secret: value withheld */ }
    else if (['textbox', 'searchbox', 'combobox'].includes(role)) {
      const value = (el as HTMLElement).isContentEditable ? (el as HTMLElement).innerText : (el as HTMLInputElement).value
      if (value) item.value = value.slice(0, 200)
    }
    out.push(item)
  }
  return out
}

// Runs inside the page: describe one numbered element, for the confirm card. Null if it is gone.
export function describeInPage(ref: number) {
  const el = document.querySelector(`[data-chrome-agent-ref="${ref}"]`) as HTMLElement | null
  if (!el) return null
  const input = el as HTMLInputElement
  const auto = (input.getAttribute('autocomplete') ?? '').toLowerCase()
  const hint = `${input.name ?? ''} ${input.id ?? ''} ${input.getAttribute('aria-label') ?? ''}`.toLowerCase()
  const blocked = /^cc-|one-time-code/.test(auto) || /card.?number|cvc|cvv|security.?code/.test(hint) ? 'a payment or one-time-code field' : undefined
  const password = input.tagName === 'INPUT' && (input.type === 'password' || /password/.test(auto))
  // Only a button's caption may name it from its value; a field's value never names the field.
  const caption = input.tagName === 'INPUT' && ['button', 'submit', 'reset'].includes(input.type) ? input.value : ''
  const own = input.tagName === 'INPUT' || input.tagName === 'TEXTAREA' || input.tagName === 'SELECT' ? '' : el.innerText
  const name = (el.getAttribute('aria-label') || [...(input.labels ?? [])].map(l => l.innerText).join(' ') || own || caption || input.placeholder || el.getAttribute('title') || input.getAttribute?.('name') || el.tagName.toLowerCase())
    .replace(/\s+/g, ' ').trim().slice(0, 100)
  // What a secret may go into: a password field, or a plain single-line input or textarea.
  const plain = (input.tagName === 'INPUT' && ['text', 'password', 'email', 'search', 'url', 'tel', ''].includes(input.type)) || input.tagName === 'TEXTAREA'
  return { tag: el.tagName.toLowerCase(), type: input.type || undefined, name, blocked, password, plain }
}

// Runs inside the page: do one action. The address is checked again here, so a navigation between
// the card and the click cannot redirect it.
// `secret` is true when the text is a vault secret, resolved by the extension for this action only.
// `expect` is the element as checked before the value was resolved: its tag and type must still
// match, so a page that swaps the field after approval cannot redirect the value.
export function actInPage(action: 'click' | 'type' | 'press', ref: number, url: string, text: string | null, key: string | null, submit: boolean, secret = false, expect: { tag: string, type?: string } | null = null) {
  if (location.href.split('#')[0] !== url.split('#')[0]) return { error: `The tab is now on ${location.href}, not the page you confirmed. Nothing was done. Read the tab again.` }
  const el = document.querySelector(`[data-chrome-agent-ref="${ref}"]`) as HTMLElement | null
  if (!el) return { error: `Element ${ref} is no longer on the page. Nothing was done. Read the tab again for fresh numbers.` }
  const input = el as HTMLInputElement
  const auto = (input.getAttribute('autocomplete') ?? '').toLowerCase()
  const hint = `${input.name ?? ''} ${input.id ?? ''} ${input.getAttribute('aria-label') ?? ''}`.toLowerCase()
  if (expect && (el.tagName.toLowerCase() !== expect.tag || (input.type || undefined) !== expect.type))
    return { error: 'The field changed after it was checked. Nothing was done. Read the tab again.' }
  if (action === 'type' && (/^cc-|one-time-code/.test(auto) || /card.?number|cvc|cvv|security.?code/.test(hint)))
    return { error: 'Typing into payment and one-time-code fields is never allowed. Nothing was done.' }
  const password = input.tagName === 'INPUT' && (input.type === 'password' || /password/.test(auto))
  if (action === 'type' && password && !secret)
    return { error: 'Only a vault secret can be typed into a password field: use {{vault:NAME}}. Nothing was done.' }
  const plain = (input.tagName === 'INPUT' && ['text', 'password', 'email', 'search', 'url', 'tel', ''].includes(input.type)) || input.tagName === 'TEXTAREA'
  if (action === 'type' && secret && !plain)
    return { error: 'A vault secret can only be typed into a password field or a plain text field. Nothing was done.' }
  el.scrollIntoView({ block: 'center', inline: 'nearest' })
  const keyboard = (k: string) => {
    const init = { key: k, code: k === ' ' ? 'Space' : k, bubbles: true, cancelable: true, composed: true }
    const target = (document.activeElement as HTMLElement | null) ?? el
    const down = target.dispatchEvent(new KeyboardEvent('keydown', init))
    if (down && k === 'Enter') {
      const form = (target as HTMLInputElement).form
      if (target.tagName === 'INPUT' && form) form.requestSubmit()
    }
    if (down && (k === 'Enter' || k === ' ') && (target.tagName === 'BUTTON' || target.getAttribute('role') === 'button')) target.click()
    target.dispatchEvent(new KeyboardEvent('keyup', init))
  }
  if (action === 'click') {
    const r = el.getBoundingClientRect()
    const at = { bubbles: true, cancelable: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 }
    el.dispatchEvent(new PointerEvent('pointerdown', { ...at, pointerType: 'mouse', isPrimary: true }))
    el.dispatchEvent(new MouseEvent('mousedown', at))
    el.focus({ preventScroll: true })
    el.dispatchEvent(new PointerEvent('pointerup', { ...at, pointerType: 'mouse', isPrimary: true }))
    el.dispatchEvent(new MouseEvent('mouseup', at))
    el.click()
  } else if (action === 'type') {
    el.focus({ preventScroll: true })
    if (el.isContentEditable) {
      // Rich editors (chat composers) listen for beforeinput/input from insertText.
      const range = document.createRange()
      range.selectNodeContents(el)
      const sel = getSelection()!
      sel.removeAllRanges()
      sel.addRange(range)
      document.execCommand('delete')
      document.execCommand('insertText', false, text ?? '')
    } else if (el.tagName === 'SELECT') {
      const select = el as unknown as HTMLSelectElement
      const option = [...select.options].find(o => o.value === text || o.text.trim() === text)
      if (!option) return { error: `No option "${text}". Options: ${[...select.options].map(o => o.text.trim()).join(', ')}` }
      select.value = option.value
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
    } else {
      // The native setter, so React and Vue see the change, then the events a person's typing fires.
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, text ?? '')
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: secret ? null : text ?? '' }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
      // Marks the field so later reads withhold its value and screenshots are refused while it
      // holds the secret (also after the page reveals it as plain text).
      if (secret) el.setAttribute('data-chrome-agent-secret', '')
      else el.removeAttribute('data-chrome-agent-secret')
    }
    if (submit) keyboard('Enter')
  } else {
    el.focus({ preventScroll: true })
    keyboard(key ?? 'Enter')
  }
  return { done: true }
}

// The element the card shows comes from the page, not from the model's description of it.
export async function describeTarget(tabId: number, ref: number) {
  // Field descriptions never depend on the address, so a reference needs no resolving here.
  const tab = await chrome.tabs.get(tabId)
  if (!canRead(tab.url ?? '')) return null
  const [res] = await chrome.scripting.executeScript({ target: { tabId }, func: describeInPage, args: [ref] })
  return (res?.result as ReturnType<typeof describeInPage>) ?? null
}

export async function listElements(tabId: number, limit = 150) {
  const [res] = await chrome.scripting.executeScript({ target: { tabId }, func: indexPage, args: [limit] })
  return (res?.result as PageElement[] | undefined) ?? []
}

// The vault entries a type action uses, and the text with them filled in. Resolved here, by the
// extension, at the moment of typing: the model only ever has the placeholders. Errors name the
// entry, never its value.
export async function resolveText(text: string): Promise<{ text: string, secret: boolean, used: VaultEntry[] }> {
  const p = parsePlaceholders(text)
  if (typeof p === 'string') throw new Error(p)
  if (p.secret) {
    const got = await resolveEntry(p.secret)
    if (!got) throw new Error(`There is no vault entry named ${p.secret}. Nothing was done. vault_keys lists the names.`)
    if (got.entry.kind !== 'secret') throw new Error(`${p.secret} is an Env entry: use {{env:${p.secret}}}. Nothing was done.`)
    return { text: got.value, secret: true, used: [got.entry] }
  }
  const used: VaultEntry[] = []
  const values = new Map<string, string>()
  for (const name of new Set(p.env)) {
    const got = await resolveEntry(name)
    if (!got) throw new Error(`There is no vault entry named ${name}. Nothing was done. vault_keys lists the names.`)
    if (got.entry.kind !== 'env') throw new Error(`${name} is a Secret: it must be typed alone as {{vault:${name}}}. Nothing was done.`)
    values.set(name, got.value)
    used.push(got.entry)
  }
  // One pass: a value that itself looks like a placeholder is typed as is, never expanded again.
  const out = text.replace(TOKEN, (_, _kind, name: string) => values.get(name.trim()) ?? '')
  if (out.length > 5000) throw new Error('The text with its vault values filled in is too long (5000 characters at most). Nothing was done.')
  return { text: out, secret: false, used }
}

// Called by trusted extension code only. `approvedAt` is when the user (or the mode) let this action
// run: a vault entry changed since then is refused, and the model must ask again.
export async function act(given: InputAction, approvedAt = Date.now()) {
  // The model may name a page by the reference it was given for an address that held a secret.
  const a = { ...given, url: exactUrl(given.url) }
  const invalid = validateAction(a)
  if (invalid) throw new Error(invalid)
  const tab = await chrome.tabs.get(a.tabId)
  if (!canRead(tab.url ?? '')) throw new Error(`Chrome does not let extensions act on ${tab.url}`)
  if (!samePage(tab.url ?? '', a.url)) throw new Error(`The tab is now on ${tab.url}, not the page you confirmed (${a.url}). Nothing was done. Read the tab again.`)
  let text = a.text ?? null, secret = false
  let expect: { tag: string, type?: string } | null = null
  if (a.action === 'type' && text !== null) {
    const resolved = await resolveText(text)
    if (resolved.used.some(e => e.updatedAt > approvedAt)) throw new Error('A vault entry this uses changed after the action was approved. Nothing was done. Ask again.')
    if (resolved.used.length) {
      // The field as it is right now, checked again just before the value goes in.
      const target = await describeTarget(a.tabId, a.ref)
      if (!target) throw new Error(`Element ${a.ref} is no longer on the page. Nothing was done. Read the tab again.`)
      if (target.blocked) throw new Error(`This is ${target.blocked}; typing into it is never allowed. Nothing was done.`)
      if (resolved.secret && !target.plain) throw new Error('A vault secret can only be typed into a password field or a plain text field. Nothing was done.')
      if (!resolved.secret && target.password) throw new Error('Only a vault secret can be typed into a password field: use {{vault:NAME}}. Nothing was done.')
      expect = { tag: target.tag, type: target.type }
    }
    text = resolved.text
    secret = resolved.secret
  }
  // Before a secret goes in, its document is marked as never to be captured (tabs.ts). If that
  // cannot be recorded, nothing is typed.
  if (secret) {
    const [doc] = await chrome.scripting.executeScript({ target: { tabId: a.tabId }, func: () => true })
    if (!doc?.documentId) throw new Error('This page could not be protected from screenshots, so nothing was typed.')
    await (await import('./tabs.ts')).protectDocument(doc.documentId)
  }
  let out: { error?: string, done?: boolean } | undefined
  try {
    const [res] = await chrome.scripting.executeScript({ target: { tabId: a.tabId }, func: actInPage, args: [a.action, a.ref, a.url, text, a.key ?? null, !!a.submit, secret, expect] })
    out = res?.result as typeof out
  } catch (e) {
    // A click that navigates can unload the page before the script returns.
    if (/frame.*(removed|unloaded)|page.*unloaded|navigat/i.test(String(e))) out = { done: true }
    else throw e
  }
  if (!out) throw new Error('The page did not answer')
  if (out.error) throw new Error(out.error)
  // Let the page react, then report where it is now, so the model can check the result.
  await new Promise(r => setTimeout(r, 400))
  const now = await chrome.tabs.get(a.tabId)
  return { done: true, action: a.action, ref: a.ref, tab: { id: a.tabId, title: now.title ?? '', url: now.url ?? '' }, note: 'Read the tab again to see the result; element numbers change when the page does.' }
}
