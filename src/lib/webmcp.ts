// WebMCP: tools a page registers with document.modelContext.registerTool(), which an agent can
// list and run. Chrome exposes the API behind chrome://flags/#enable-webmcp-testing or an origin
// trial. The page's own JavaScript runs the tool, so calls go through the page's main world.
import { canRead } from './tabs.ts'

export interface PageTool {
  name: string
  title?: string
  frame: string
  frameUrl?: string
  description: string
  inputSchema: unknown
  annotations?: Record<string, unknown>
}

export interface PageToolList {
  tabId: number
  title: string
  url: string
  available: boolean
  tools: PageTool[]
  note?: string
}

// Runs inside the page (MAIN world). Self-contained: chrome.scripting serializes it.
// Results must be structured-clonable, so schemas are copied through JSON.
async function listInPage() {
  const mc = (document as unknown as { modelContext?: { getTools?: () => Promise<unknown[]> } }).modelContext
  if (typeof mc?.getTools !== 'function') return { available: false, tools: [] }
  // getTools() includes same-origin frames; each tool's source is the Window that registered it.
  // A frame is named by its index path in window.frames ("top", "0", "0.1"), so a call can
  // name the exact frame and the confirm card can show it.
  const framePath = (w: unknown): string | null => {
    if (!w || w === window) return 'top'
    const find = (win: Window, prefix: string): string | null => {
      for (let i = 0; i < win.frames.length; i++) {
        const f = win.frames[i]!, path = prefix ? `${prefix}.${i}` : String(i)
        if (f === w) return path
        const inner = find(f, path)
        if (inner) return inner
      }
      return null
    }
    return find(window, '')
  }
  const frameUrl = (w: unknown) => { try { return w && w !== window ? (w as Window).location.href : undefined } catch { return undefined } }
  try {
    const tools = await mc.getTools() as Array<Record<string, unknown>>
    const plain = (v: unknown) => {
      if (typeof v === 'string') { try { return JSON.parse(v) } catch { return v } }
      try { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)) } catch { return undefined }
    }
    return {
      available: true,
      tools: tools.map(t => ({
        name: String(t.name),
        title: t.title ? String(t.title) : undefined,
        description: String(t.description ?? ''),
        frame: framePath(t.source) ?? 'unknown',
        frameUrl: frameUrl(t.source),
        inputSchema: plain(t.inputSchema) ?? { type: 'object', properties: {} },
        annotations: plain(t.annotations)
      }))
    }
  } catch (e) {
    return { available: true, tools: [], error: e instanceof Error ? e.message : String(e) }
  }
}

// Runs inside the page (MAIN world). Errors are returned, not thrown, because
// chrome.scripting does not pass exceptions from injected functions back.
async function executeInPage(name: string, input: Record<string, unknown>, expectedUrl: string, frame: string | null) {
  const strip = (u: string) => u.split('#')[0]
  if (strip(location.href) !== strip(expectedUrl))
    return { error: `The tab is now on ${location.href}, not the page you confirmed (${expectedUrl}). Nothing was run. Call page_tools again.` }
  const mc = (document as unknown as {
    modelContext?: {
      getTools?: () => Promise<Array<{ name: string, source?: unknown }>>
      executeTool?: (tool: unknown, input: Record<string, unknown>) => Promise<string | null>
    }
  }).modelContext
  if (typeof mc?.getTools !== 'function' || typeof mc.executeTool !== 'function')
    return { error: 'This page does not expose WebMCP tools.' }
  try {
    // Same path scheme as listInPage (kept inline: injected functions must be self-contained).
    const framePath = (w: unknown): string | null => {
      if (!w || w === window) return 'top'
      const find = (win: Window, prefix: string): string | null => {
        for (let i = 0; i < win.frames.length; i++) {
          const f = win.frames[i]!, path = prefix ? `${prefix}.${i}` : String(i)
          if (f === w) return path
          const inner = find(f, path)
          if (inner) return inner
        }
        return null
      }
      return find(window, '')
    }
    const named = (await mc.getTools()).filter(t => t.name === name)
    const matches = frame ? named.filter(t => framePath(t.source) === frame) : named
    if (!named.length) return { error: `The page has no tool named "${name}". Call page_tools to see what it offers.` }
    if (!matches.length) return { error: `No tool named "${name}" in frame ${frame}. Nothing was run. Call page_tools again.` }
    if (matches.length > 1) return { error: `More than one frame offers "${name}". Nothing was run. Call it again with the frame from page_tools.` }
    const tool = matches[0]!
    const result = await mc.executeTool(tool, input)
    if (result === null) return { navigated: true, result: null }
    let parsed: unknown = result
    if (typeof result === 'string') { try { parsed = JSON.parse(result) } catch { /* plain text */ } }
    try { return { result: JSON.parse(JSON.stringify(parsed ?? null)) } } catch { return { result: String(parsed) } }
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) }
  }
}

const UNAVAILABLE = 'This page offers no WebMCP tools. Either it registers none, or WebMCP is not enabled in this Chrome (chrome://flags/#enable-webmcp-testing, or the site\'s origin trial).'

export async function listPageTools(tabId: number): Promise<PageToolList> {
  const tab = await chrome.tabs.get(tabId)
  const base = { tabId, title: tab.title ?? '', url: tab.url ?? '' }
  if (!canRead(tab.url ?? '')) return { ...base, available: false, tools: [], note: `Chrome does not let extensions run on ${tab.url}` }
  const [res] = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: listInPage })
  const out = res?.result as { available: boolean, tools: PageTool[], error?: string } | undefined
  if (!out) return { ...base, available: false, tools: [], note: UNAVAILABLE }
  if (out.error) return { ...base, available: true, tools: [], note: `The page's tool list failed: ${out.error}` }
  return { ...base, ...out, note: out.tools.length ? undefined : UNAVAILABLE }
}

// The call is bound to the page it was confirmed for: if the tab has moved to another URL since
// page_tools listed it, nothing runs (checked again inside the page to close the race).
export async function callPageTool(tabId: number, given: string, name: string, input: Record<string, unknown> = {}, frame?: string) {
  const { exactUrl } = await import('./redact.ts')
  const url = exactUrl(given)
  const tab = await chrome.tabs.get(tabId)
  if (!canRead(tab.url ?? '')) throw new Error(`Chrome does not let extensions run on ${tab.url}`)
  if ((tab.url ?? '').split('#')[0] !== url.split('#')[0])
    throw new Error(`The tab is now on ${tab.url}, not the page you confirmed (${url}). Nothing was run. Call page_tools again.`)
  let out: { error?: string, navigated?: boolean, result?: unknown } | undefined
  try {
    const [res] = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: executeInPage, args: [name, input, url, frame ?? null] })
    out = res?.result as typeof out
  } catch (e) {
    // A tool that navigates can unload the page before the injected script returns.
    if (/frame.*(removed|unloaded)|page.*unloaded|navigat/i.test(String(e))) out = { navigated: true }
    else throw e
  }
  if (!out) throw new Error('The page did not return a result')
  if (out.error) throw new Error(out.error)
  return {
    tool: name,
    tab: { id: tabId, title: tab.title ?? '', url: tab.url ?? '' },
    ...(out.navigated ? { navigated: true, note: 'The tool started a navigation, so the page returned no result. Read the tab to see where it went.' } : { result: out.result })
  }
}
