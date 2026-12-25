// Whether a branch's work is in the default branch even though its commits aren't: squash-merged or rebase-merged on
// GitHub, or cherry-picked. git can tell from content alone, with no network: merge the branch's own change (from the
// commit it's counted from to its tip) into the default branch, and if that leaves the default branch's tree exactly as
// it is, every line of it is already there. One `git merge-tree --stdin` call answers a whole batch. A change the
// default branch has since edited further reads as not merged, which errs on the side of showing the branch.
//
// A verdict never changes for the same three commits, so it's kept for as long as the extension runs: each tip is
// checked once, and a stack's next read only checks what's new.
import type { ExtensionHost } from '@kothar/extension-api'

type Run = ExtensionHost['run']
const TIMEOUT_MS = 60_000
// Lines per git call; a bigger batch would only make one call slower.
const BATCH = 100
// Verdicts kept; past this the oldest go.
const KEPT = 20_000

// One branch to check: its own change is from..tip, checked against base (a commit).
export type SquashCheck = { key: string; base: string; from: string; tip: string }

export const squashKey = (base: string, from: string, tip: string) => `${base} ${from} ${tip}`

const verdicts = new Map<string, boolean>()
let generation = 0

// What's known about a check: true (its work is in the default branch), false, or undefined (not checked yet).
export const verdictOf = (key: string) => verdicts.get(key)
// Goes up whenever a verdict is learned, so stacks built before can tell they're out of date.
export const verdictGeneration = () => generation

function remember(key: string, merged: boolean) {
  verdicts.set(key, merged)
  if (verdicts.size > KEPT) verdicts.delete(verdicts.keys().next().value!)
}

// merge-tree --stdin -z --name-only --no-messages: per merge, "<1 clean | 0 conflicts>\0<tree>\0", the conflicted
// files' names each ending in \0, then one more \0.
export function parseMergeTrees(out: string): { clean: boolean; tree: string }[] {
  const parts = out.split('\0')
  const results: { clean: boolean; tree: string }[] = []
  let i = 0
  while (i + 1 < parts.length && (parts[i] === '0' || parts[i] === '1')) {
    const clean = parts[i] === '1'
    const tree = parts[i + 1]!
    i += 2
    while (i < parts.length && parts[i] !== '') i++
    i++
    results.push({ clean, tree })
  }
  return results
}

// Feeds merge-tree its lines on stdin: host.run has no stdin, so a tiny sh script prints its arguments into it.
const SCRIPT = 'printf "%s\\n" "$@" | git merge-tree --write-tree --stdin -z --name-only --no-messages'

// Checks a batch and keeps the verdicts. baseTree: the default branch's tree, which a merged branch leaves unchanged.
// A git too old for merge-tree --stdin (before 2.40), or any failure, counts as not merged, so it's asked once only.
export async function checkSquashed(run: Run, repo: string, baseTree: string, checks: SquashCheck[]): Promise<void> {
  const todo = checks.filter((c, i) => verdicts.get(c.key) === undefined && checks.findIndex((d) => d.key === c.key) === i)
  if (!todo.length) return
  for (let start = 0; start < todo.length; start += BATCH) {
    const batch = todo.slice(start, start + BATCH)
    const lines = batch.map((c) => `${c.from} -- ${c.base} ${c.tip}`)
    let results: { clean: boolean; tree: string }[] = []
    try {
      const out = await run('sh', ['-c', SCRIPT, 'kothar-git', ...lines], { cwd: repo, timeoutMs: TIMEOUT_MS })
      if (out.code === 0 || out.code === 1) results = parseMergeTrees(out.stdout)
    } catch {
      // Counted as not merged below.
    }
    batch.forEach((c, i) => {
      const r = results[i]
      remember(c.key, !!r && r.clean && r.tree === baseTree)
    })
  }
  generation++
}

// For tests: forget every verdict.
export function forgetVerdicts() {
  verdicts.clear()
  generation++
}
