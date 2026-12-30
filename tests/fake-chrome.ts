// An in-memory chrome.storage for unit tests: local and session areas with get/set/remove/getKeys,
// onChanged, and controls to fail or hold chosen operations so overlapping writes can be ordered
// exactly. `getKeys` can be removed to exercise the Chrome 116 fallback.

type Data = Record<string, unknown>
type Op = 'get' | 'set' | 'remove'
interface Rule { area: string, op: Op, match: RegExp, fail?: string, times: number, gate?: Gate }
export interface Gate { reached: Promise<void>, open: () => void }

const clone = <T>(v: T): T => v === undefined ? v : structuredClone(v)

// The protection lock (protect.ts) is a Web Lock, which Chrome always has. Without one the tests
// would pass over an unlocked fallback and miss every coordination failure, so refuse to run.
if (!(globalThis.navigator as Navigator | undefined)?.locks) {
  throw new Error(`These tests need Web Locks (navigator.locks), in Node 24 or later; this is Node ${process.versions.node}.`)
}

export function installFakeChrome(opts: { getKeys?: boolean } = {}) {
  const stores: Record<string, Data> = { local: {}, session: {} }
  const listeners: Array<(changes: Record<string, { oldValue?: unknown, newValue?: unknown }>, area: string) => void> = []
  const rules: Rule[] = []
  const calls: Array<{ area: string, op: Op, keys: string[], items?: Data }> = []

  async function check(area: string, op: Op, keys: string[]) {
    calls.push({ area, op, keys })
    for (const r of rules) {
      if (r.area !== area || r.op !== op || r.times === 0 || !keys.some(k => r.match.test(k))) continue
      r.times--
      if (r.gate) { const g = r.gate as Gate & { _hit: () => void, _wait: Promise<void> }; g._hit(); await g._wait }
      if (r.fail) throw new Error(r.fail)
    }
  }
  function notify(area: string, changes: Record<string, { oldValue?: unknown, newValue?: unknown }>) {
    if (Object.keys(changes).length) for (const l of listeners) l(changes, area)
  }
  function makeArea(name: string) {
    const data = () => stores[name]!
    const a: Record<string, unknown> = {
      async get(keys: string | string[] | null) {
        const list = keys === null ? Object.keys(data()) : ([] as string[]).concat(keys)
        await check(name, 'get', list)
        return Object.fromEntries(list.filter(k => k in data()).map(k => [k, clone(data()[k])]))
      },
      async set(items: Data) {
        await check(name, 'set', Object.keys(items))
        calls.push({ area: name, op: 'set', keys: Object.keys(items), items: clone(items) as Data, done: true } as never)
        const changes: Record<string, { oldValue?: unknown, newValue?: unknown }> = {}
        for (const [k, v] of Object.entries(items)) { changes[k] = { oldValue: data()[k], newValue: clone(v) }; data()[k] = clone(v) }
        notify(name, changes)
      },
      async remove(keys: string | string[]) {
        const list = ([] as string[]).concat(keys)
        await check(name, 'remove', list)
        const changes: Record<string, { oldValue?: unknown }> = {}
        for (const k of list) if (k in data()) { changes[k] = { oldValue: data()[k] }; delete data()[k] }
        notify(name, changes)
      }
    }
    if (opts.getKeys !== false) a.getKeys = async () => { await check(name, 'get', ['*']); return Object.keys(data()) }
    return a
  }
  ;(globalThis as Record<string, unknown>).chrome = {
    storage: {
      local: makeArea('local'),
      session: makeArea('session'),
      onChanged: { addListener: (f: typeof listeners[number]) => listeners.push(f) }
    }
  }
  return {
    stores,
    calls,
    // Fail the next `times` matching operations (Infinity: until cleared).
    fail(area: string, op: Op, match: RegExp, times = 1, message = 'QUOTA_BYTES quota exceeded') {
      rules.push({ area, op, match, fail: message, times })
    },
    // Hold the next matching operation until the returned gate is opened.
    hold(area: string, op: Op, match: RegExp): Gate {
      let hit!: () => void, release!: () => void
      const reached = new Promise<void>(r => { hit = r })
      const wait = new Promise<void>(r => { release = r })
      const gate = { reached, open: release, _hit: hit, _wait: wait }
      rules.push({ area, op, match, times: 1, gate })
      return gate
    },
    clear() { rules.length = 0 }
  }
}
