// Acting on a page for the model: list what can be clicked or typed into, then click, type or press
// a key on one of them. Every action waits for the user's Run on a card that shows the element as the
// page itself describes it, the tab and its address, and the exact text. The functions that run inside
// the page are self-contained because chrome.scripting serializes them.
import { canRead } from './tabs.ts'

export interface PageElement {
  ref: number
  role: string
  name: string
  value?: string
  // Why typing is refused here (a password or payment field), if it is.
  blocked?: string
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

// What the model may ask for. Checked before the card is shown and again before anything runs.
export function validateAction(a: Partial<InputAction>): string | null {
  if (!Number.isInteger(a.tabId)) return 'tabId is required.'
  if (typeof a.url !== 'string' || !a.url) return 'url is required: the page address read_tab returned.'
  if (!Number.isInteger(a.ref) || (a.ref ?? 0) < 1) return 'ref is required: an element number from read_tab.'
  if (a.action === 'type') {
    if (typeof a.text !== 'string') return 'text is required to type.'
    if (a.text.length > 5000) return 'text is too long (5000 characters at most).'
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
  const sensitive = (el: Element) => {
    const input = el as HTMLInputElement
    const auto = (input.getAttribute('autocomplete') ?? '').toLowerCase()
    const hint = `${input.name ?? ''} ${input.id ?? ''} ${input.getAttribute('aria-label') ?? ''}`.toLowerCase()
    if (input.type === 'password' || /password/.test(auto)) return 'a password field'
    if (/^cc-|one-time-code/.test(auto) || /card.?number|cvc|cvv|security.?code/.test(hint)) return 'a payment or one-time-code field'
    return undefined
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
  const nameOf = (el: Element) => {
    const h = el as HTMLElement & { labels?: NodeListOf<HTMLLabelElement>, placeholder?: string, value?: string, alt?: string }
    const labelled = el.getAttribute('aria-labelledby')?.split(/\s+/).map(id => document.getElementById(id)?.innerText ?? '').join(' ')
    const text = labelled || el.getAttribute('aria-label') || [...(h.labels ?? [])].map(l => l.innerText).join(' ') ||
      (h.tagName === 'INPUT' && ['button', 'submit', 'reset'].includes((h as HTMLInputElement).type) ? h.value : '') ||
      h.innerText || h.placeholder || el.getAttribute('title') || h.alt || el.getAttribute('name') || ''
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
  const blocked = input.type === 'password' || /password/.test(auto) ? 'a password field'
    : /^cc-|one-time-code/.test(auto) || /card.?number|cvc|cvv|security.?code/.test(hint) ? 'a payment or one-time-code field' : undefined
  const name = (el.getAttribute('aria-label') || [...(input.labels ?? [])].map(l => l.innerText).join(' ') || el.innerText || input.placeholder || input.value || el.getAttribute('title') || el.tagName.toLowerCase())
    .replace(/\s+/g, ' ').trim().slice(0, 100)
  return { tag: el.tagName.toLowerCase(), type: input.type || undefined, name, blocked }
}

// Runs inside the page: do one action. The address is checked again here, so a navigation between
// the card and the click cannot redirect it.
export function actInPage(action: 'click' | 'type' | 'press', ref: number, url: string, text: string | null, key: string | null, submit: boolean) {
  if (location.href.split('#')[0] !== url.split('#')[0]) return { error: `The tab is now on ${location.href}, not the page you confirmed. Nothing was done. Read the tab again.` }
  const el = document.querySelector(`[data-chrome-agent-ref="${ref}"]`) as HTMLElement | null
  if (!el) return { error: `Element ${ref} is no longer on the page. Nothing was done. Read the tab again for fresh numbers.` }
  const input = el as HTMLInputElement
  const auto = (input.getAttribute('autocomplete') ?? '').toLowerCase()
  const hint = `${input.name ?? ''} ${input.id ?? ''} ${input.getAttribute('aria-label') ?? ''}`.toLowerCase()
  if (action === 'type' && (input.type === 'password' || /password/.test(auto) || /^cc-|one-time-code/.test(auto) || /card.?number|cvc|cvv|security.?code/.test(hint)))
    return { error: 'Typing into password, payment and one-time-code fields is never allowed. Nothing was done.' }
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
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text ?? '' }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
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
  const tab = await chrome.tabs.get(tabId)
  if (!canRead(tab.url ?? '')) return null
  const [res] = await chrome.scripting.executeScript({ target: { tabId }, func: describeInPage, args: [ref] })
  return (res?.result as ReturnType<typeof describeInPage>) ?? null
}

export async function listElements(tabId: number, limit = 150) {
  const [res] = await chrome.scripting.executeScript({ target: { tabId }, func: indexPage, args: [limit] })
  return (res?.result as PageElement[] | undefined) ?? []
}

export async function act(a: InputAction) {
  const invalid = validateAction(a)
  if (invalid) throw new Error(invalid)
  const tab = await chrome.tabs.get(a.tabId)
  if (!canRead(tab.url ?? '')) throw new Error(`Chrome does not let extensions act on ${tab.url}`)
  if (!samePage(tab.url ?? '', a.url)) throw new Error(`The tab is now on ${tab.url}, not the page you confirmed (${a.url}). Nothing was done. Read the tab again.`)
  let out: { error?: string, done?: boolean } | undefined
  try {
    const [res] = await chrome.scripting.executeScript({ target: { tabId: a.tabId }, func: actInPage, args: [a.action, a.ref, a.url, a.text ?? null, a.key ?? null, !!a.submit] })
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
