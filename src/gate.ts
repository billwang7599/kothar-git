// A cap on the git and gh processes the extension runs at once, across every space and tab. Kothar starts each one from
// its main process, so a space with a hundred worktrees read all at once used to start hundreds together and hold the
// whole app up while it did. Calls past the cap wait their turn, the most urgent first: the files as a turn starts,
// before its agent changes them ('first'), then what the user just clicked or has open in a pop-out ('now'), then the
// tab ('soon'), then reads nobody is looking at ('later').
import type { ExtensionHost } from '@kothar/extension-api'

// Few enough that spawning never takes over the main thread, enough that one slow git (a big diff) doesn't hold the rest.
export const AT_ONCE = 5

export type Priority = 'first' | 'now' | 'soon' | 'later'
const ORDER: Priority[] = ['first', 'now', 'soon', 'later']

export function createGate(limit = AT_ONCE) {
  let running = 0
  let peak = 0
  const queues: Record<Priority, (() => void)[]> = { first: [], now: [], soon: [], later: [] }
  const next = () => {
    while (running < limit) {
      const start = ORDER.map((p) => queues[p]).find((q) => q.length)?.shift()
      if (!start) return
      running++
      peak = Math.max(peak, running)
      start()
    }
  }
  const run = <T>(start: () => Promise<T>, priority: Priority = 'soon') =>
    new Promise<T>((resolve, reject) => {
      queues[priority].push(() => {
        let started: Promise<T>
        try {
          started = start()
        } catch (error) {
          started = Promise.reject(error)
        }
        started.then(resolve, reject).finally(() => {
          running--
          next()
        })
      })
      next()
    })
  // A host whose run goes through the gate at this priority; everything else is the host's own. One per host and
  // priority, so a host is wrapped once however often it's asked for.
  const hosts = new WeakMap<ExtensionHost, Map<Priority, ExtensionHost>>()
  const gated = (host: ExtensionHost, priority: Priority): ExtensionHost => {
    const byPriority = hosts.get(host) ?? new Map<Priority, ExtensionHost>()
    hosts.set(host, byPriority)
    let wrapped = byPriority.get(priority)
    if (!wrapped) {
      const gatedRun: ExtensionHost['run'] = (command, args, options) => run(() => host.run(command, args, options), priority)
      wrapped = new Proxy(host, { get: (target, key) => (key === 'run' ? gatedRun : Reflect.get(target, key)) })
      byPriority.set(priority, wrapped)
    }
    return wrapped
  }
  return {
    run,
    gated,
    get running() {
      return running
    },
    get waiting() {
      return ORDER.reduce((n, p) => n + queues[p].length, 0)
    },
    get peak() {
      return peak
    },
  }
}
