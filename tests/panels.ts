// Simulated side panels for unit tests. Each panel is its own copy of the storage modules (its own
// save queue, its own memory of which revision it last read), all over one shared fake storage, the
// way real panels in different windows share chrome.storage. A resolve hook tags every src/lib import
// with the panel's name, so a panel's modules import each other and nothing from another panel.
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, next) {
    const panel = /[?&]panel=([^&]+)/.exec(context.parentURL ?? '')?.[1]
    const out = next(specifier, context)
    if (panel && out.url.includes('/src/lib/') && !out.url.includes('panel=')) return { ...out, url: `${out.url}?panel=${panel}` }
    return out
  }
})

let n = 0
export async function panel() {
  const tag = `p${++n}`
  const at = (m: string) => new URL(`../src/lib/${m}.ts?panel=${tag}`, import.meta.url).href
  const history = await import(at('history')) as typeof import('../src/lib/history.ts')
  const saves = await import(at('saves')) as typeof import('../src/lib/saves.ts')
  const settings = await import(at('settings')) as typeof import('../src/lib/settings.ts')
  const store = await import(at('store')) as typeof import('../src/lib/store.ts')
  const vault = await import(at('vault')) as typeof import('../src/lib/vault.ts')
  const redact = await import(at('redact')) as typeof import('../src/lib/redact.ts')
  const input = await import(at('input')) as typeof import('../src/lib/input.ts')
  const lock = await import(at('lock')) as typeof import('../src/lib/lock.ts')
  const protect = await import(at('protect')) as typeof import('../src/lib/protect.ts')
  const unlock = await import(at('unlock')) as typeof import('../src/lib/unlock.ts')
  return { history, saves, settings, store, vault, redact, input, lock, protect, unlock }
}
