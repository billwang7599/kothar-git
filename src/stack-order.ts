// The order the user declared for a repo's stacks: which branch goes on which. So a planned stack (local branches
// that aren't on each other yet) shows as it will be pushed, and branches on one commit stand in the order meant. Kept
// as one plain JSON file in the extension's own folder, by repo folder, since a repo can be in more than one space:
// { "<repo folder>": { "<branch>": "<the branch it goes on, '' for the default branch>" } }.
import type { ExtensionStorage } from '@kothar/extension-api'
import type { StackOrder } from './stacks.ts'

export const ORDER_FILE = 'stack-order.json'

type Orders = Record<string, StackOrder>

function loadAll(storage: ExtensionStorage): Orders {
  try {
    const parsed = JSON.parse(storage.read(ORDER_FILE) ?? '{}') as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Orders = {}
    for (const [repo, order] of Object.entries(parsed as Record<string, unknown>)) {
      if (!order || typeof order !== 'object' || Array.isArray(order)) continue
      const clean: StackOrder = {}
      for (const [branch, on] of Object.entries(order as Record<string, unknown>)) if (typeof on === 'string') clean[branch] = on
      if (Object.keys(clean).length) out[repo] = clean
    }
    return out
  } catch {
    return {}
  }
}

// A repo's declared order, or undefined when the user declared nothing there.
export function loadOrder(storage: ExtensionStorage, repo: string): StackOrder | undefined {
  return loadAll(storage)[repo]
}

// Says branch goes on parent ('' for the default branch), or, with parent undefined, forgets what was said about it.
export function declareParent(storage: ExtensionStorage, repo: string, branch: string, parent: string | undefined) {
  const all = loadAll(storage)
  const order = { ...all[repo] }
  if (parent === undefined) delete order[branch]
  else order[branch] = parent
  if (Object.keys(order).length) all[repo] = order
  else delete all[repo]
  if (Object.keys(all).length) storage.write(ORDER_FILE, `${JSON.stringify(all, null, 2)}\n`)
  else storage.remove(ORDER_FILE)
}

// Forgets what was declared about branches that no longer exist, so the file doesn't grow with deleted branches.
export function pruneOrder(storage: ExtensionStorage, repo: string, exists: (branch: string) => boolean) {
  const order = loadOrder(storage, repo)
  if (!order) return
  const gone = Object.entries(order).filter(([branch, on]) => !exists(branch) || (on !== '' && !exists(on)))
  for (const [branch] of gone) declareParent(storage, repo, branch, undefined)
}
