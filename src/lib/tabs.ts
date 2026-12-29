// Browser access for the model: list, read and screenshot tabs. Page actions are in webmcp.ts.

export interface TabInfo {
  id: number
  windowId: number
  title: string
  url: string
  active: boolean
  favIconUrl?: string
}

const toInfo = (t: chrome.tabs.Tab): TabInfo => ({
  id: t.id!,
  windowId: t.windowId,
  title: t.title ?? '',
  url: t.url ?? '',
  active: !!t.active,
  favIconUrl: t.favIconUrl
})

export async function activeTab(): Promise<TabInfo | null> {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
  return tab?.id ? toInfo(tab) : null
}

export async function listTabs(): Promise<TabInfo[]> {
  const tabs = await chrome.tabs.query({})
  return tabs.filter(t => t.id !== undefined).map(toInfo)
}

const RESTRICTED = /^(chrome|chrome-extension|edge|about|devtools|view-source):|^https:\/\/chromewebstore\.google\.com|^https:\/\/chrome\.google\.com\/webstore/

export function canRead(url: string) {
  return !!url && !RESTRICTED.test(url)
}

// Runs inside the page. Keeps it self-contained: it is serialized by chrome.scripting.
function extractPage(maxChars: number) {
  const selection = String(getSelection() ?? '').trim()
  const main = document.querySelector('main, article, [role="main"]') as HTMLElement | null
  const text = ((main?.innerText?.length ?? 0) > 500 ? main!.innerText : document.body?.innerText ?? '')
    .replace(/\n{3,}/g, '\n\n').trim()
  const description = document.querySelector('meta[name="description"]')?.getAttribute('content') ?? ''
  const links = [...document.querySelectorAll('a[href]')].slice(0, 60).map(a => {
    const el = a as HTMLAnchorElement
    return { text: el.innerText.trim().slice(0, 80), href: el.href }
  }).filter(l => l.text)
  return {
    title: document.title,
    url: location.href,
    description,
    selection,
    text: text.slice(0, maxChars),
    truncated: text.length > maxChars,
    totalChars: text.length,
    links
  }
}

export async function readTab(tabId: number, maxChars = 40000) {
  const tab = await chrome.tabs.get(tabId)
  if (!canRead(tab.url ?? '')) throw new Error(`Chrome does not let extensions read ${tab.url}`)
  const [result] = await chrome.scripting.executeScript({ target: { tabId }, func: extractPage, args: [maxChars] })
  if (!result?.result) throw new Error('The page did not return any content')
  // Numbered controls and fields, for act_in_tab. Imported here to keep one read per page.
  const { listElements } = await import('./input.ts')
  return { tabId, ...result.result, elements: await listElements(tabId).catch(() => []) }
}

// Documents a vault secret was typed into. Masking a secret in pixels is not reliable, so these are
// never captured. Kept in session storage (every panel sees them, gone when Chrome closes) and keyed
// by Chrome's document id: a navigation makes a new document, which starts unprotected.
const PROTECTED = 'protectedDocs'
const MAX_PROTECTED = 200
export async function protectDocument(documentId: string) {
  const list = ((await chrome.storage.session.get(PROTECTED))[PROTECTED] as string[] | undefined) ?? []
  if (!list.includes(documentId)) await chrome.storage.session.set({ [PROTECTED]: [...list, documentId].slice(-MAX_PROTECTED) })
}

// Runs inside the page: whether a field the extension typed a secret into is still there with a
// value. The page itself could remove the mark, which is why the document id is what decides.
function holdsVaultValue() {
  return [...document.querySelectorAll<HTMLInputElement>('[data-chrome-agent-secret]')].some(el => !!el.value)
}

// captureVisibleTab can only capture the tab that is showing in its window, so switch to it
// first and switch back afterwards. A document a secret was typed into is never captured: nothing is
// taken, so no image exists to leak. Checking needs no secret value in the page.
export async function screenshotTab(tabId: number) {
  const tab = await chrome.tabs.get(tabId)
  if (!canRead(tab.url ?? '')) throw new Error(`Chrome does not let extensions capture ${tab.url}`)
  const refuse = () => new Error('The screenshot was not taken: a value from the vault was typed into this page. Read the tab instead; vault values are removed from what read_tab returns.')
  const [check] = await chrome.scripting.executeScript({ target: { tabId }, func: holdsVaultValue }).catch(() => [])
  if (!check) throw refuse()
  const list = ((await chrome.storage.session.get(PROTECTED))[PROTECTED] as string[] | undefined) ?? []
  if (check.result !== false || list.includes(check.documentId)) throw refuse()
  const [previous] = await chrome.tabs.query({ active: true, windowId: tab.windowId })
  const switched = previous?.id !== tabId
  if (switched) {
    await chrome.tabs.update(tabId, { active: true })
    await new Promise(r => setTimeout(r, 350))
  }
  try {
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 70 })
    return { dataUrl, title: tab.title ?? '', url: tab.url ?? '' }
  } finally {
    if (switched && previous?.id) await chrome.tabs.update(previous.id, { active: true })
  }
}
