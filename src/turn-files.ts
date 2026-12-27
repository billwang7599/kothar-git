// Which files a turn changed, for the line under it ("3 files changed on main"): what's uncommitted in the chat's own
// folders when it starts, against what is when it ends, and what was committed between. Kothar doesn't wait for this
// before the agent starts, so git may answer after the agent's first edits. What can be known at once is therefore read
// at once, without git (the time and the commit checked out), and a file changed since that time counts as the turn's
// even if git already listed it.
import { statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseNumstat } from './numstat.ts'
import { headShaOf } from './ref-files.ts'
import { git, tryGit, type Run } from './repo-state.ts'
import { plural } from './viewer-tab.ts'

// path → how git counts its change, and the file's size and time on disk, so an edit that leaves the count the same
// (a second one to a new file) still shows.
export type Snapshot = { head?: string; files: Map<string, string> }
type Start = { at: number; head: string | null | undefined }

export const startOf = (path: string): Start => ({ at: Date.now(), head: headShaOf(path) })

// File times lag the clock by up to a kernel tick.
const TICK_MS = 20
function changedAt(path: string, file: string): number {
  try {
    return statSync(join(path, file)).ctimeMs
  } catch {
    // Deleted: its folder changed when it went.
    for (let dir = dirname(join(path, file)); dir.length >= path.length; dir = dirname(dir)) {
      try {
        return statSync(dir).mtimeMs
      } catch {
        // That folder went too.
      }
    }
    return 0
  }
}
const onDisk = (path: string, file: string) => {
  try {
    const s = statSync(join(path, file))
    return `${s.size}:${s.mtimeMs}`
  } catch {
    return 'gone'
  }
}

// start: when the turn began, for the snapshot at its start; without it, everything as it is now.
export async function snapshot(run: Run, path: string, start?: Start): Promise<Snapshot> {
  const head = start?.head === null ? undefined : (start?.head ?? (await tryGit(run, path, ['rev-parse', 'HEAD'])))
  const [tracked, untracked] = await Promise.all([
    head ? git(run, path, ['diff', '--numstat', '-z', '--no-renames', head]).catch(() => '') : '',
    git(run, path, ['ls-files', '-z', '--others', '--exclude-standard']).catch(() => ''),
  ])
  const files = new Map<string, string>()
  const add = (file: string, counts: string) => {
    if (!start || changedAt(path, file) < start.at - TICK_MS) files.set(file, `${counts} ${onDisk(path, file)}`)
  }
  for (const f of parseNumstat(tracked)) add(f.path, `${f.added}/${f.removed}/${f.binary ?? ''}`)
  for (const file of untracked.split('\0').filter(Boolean)) add(file, 'new')
  return { ...(head && { head }), files }
}

export async function changedSince(run: Run, path: string, before: Snapshot, after: Snapshot) {
  const changed = new Set<string>()
  if (before.head && after.head && before.head !== after.head) {
    const committed = await git(run, path, ['diff', '--name-only', '-z', '--no-renames', before.head, after.head]).catch(() => '')
    committed.split('\0').filter(Boolean).forEach((file) => changed.add(file))
  }
  for (const [file, line] of after.files) if (before.files.get(file) !== line) changed.add(file)
  for (const file of before.files.keys()) if (!after.files.has(file)) changed.add(file)
  return changed.size
}

export function noteText(counts: { branch: string; files: number }[]) {
  const changed = counts.filter((c) => c.files > 0)
  if (!changed.length) return undefined
  const [first, ...rest] = changed
  const others = rest.map((c) => `${c.files} on ${c.branch}`)
  return [`${plural(first!.files, 'file')} changed on ${first!.branch}`, ...others].join(', ')
}
