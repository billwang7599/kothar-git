// What each branch pointed at before, from git's reflogs: so a branch built on an older version of another (amended,
// rebased, or moved on since) is still known to sit on it, and branches on one commit stack in the order they were
// made. Read straight from the git folder's logs/ files, alongside stacks.ts's git calls, so it costs no git call of
// its own. The Machine is this computer for now, so the file system can tell, as rare-reads does. A repo with reflogs
// off (or a bare one) just has none: stacks then read as git alone shows them.
import type { Dirent } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { gitDirsOf } from './rare-reads.ts'

// A commit a branch once pointed at, and when it moved there (seconds).
export type OldTip = { name: string; time: number }

export type Reflogs = {
  // Commit → the branches that pointed at it once, earliest first. Only where a branch moved to by itself (a commit, an
  // amend, a rebase, a reset, a fetch): the commit a branch was made from isn't its own, so "Created from" lines don't count.
  old: Map<string, OldTip[]>
  // Branch → when it was made (seconds), from its reflog's first line.
  created: Map<string, number>
  // Branch → every commit it pointed at here, from its local reflog alone (origin's doesn't count): what this computer
  // had as that branch, so origin's copy can be told apart as the branch's own older version (stacks.ts).
  mine?: Map<string, Set<string>>
}

export const NO_REFLOGS: Reflogs = { old: new Map(), created: new Map() }

// One reflog line: "<old> <new> <name> <email> <time> <zone>\t<message>".
const LINE = /^([0-9a-f]{40,64}) ([0-9a-f]{40,64}) .*?> (\d+) [+-]\d{4}/

// Adds one branch's reflog to what's known.
export function addReflog(into: Reflogs, name: string, text: string, local = false) {
  for (const line of text.split('\n')) {
    const m = LINE.exec(line)
    if (!m) continue
    const [, from, to, at] = m as unknown as [string, string, string, string]
    const time = Number(at)
    if (local && into.mine && !/^0+$/.test(to)) {
      const had = into.mine.get(name)
      if (had) had.add(to)
      else into.mine.set(name, new Set([to]))
    }
    if (/^0+$/.test(from)) {
      const was = into.created.get(name)
      if (was === undefined || time < was) into.created.set(name, time)
      continue
    }
    if (/^0+$/.test(to)) continue
    const list = into.old.get(to)
    if (!list) into.old.set(to, [{ name, time }])
    else if (!list.some((t) => t.name === name)) {
      list.push({ name, time })
      list.sort((a, b) => a.time - b.time)
    }
  }
}

async function filesUnder(dir: string, prefix: string, out: { name: string; file: string }[]) {
  let entries: Dirent[]
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  await Promise.all(
    entries.map((e) =>
      e.isDirectory() ? filesUnder(join(dir, e.name), `${prefix}${e.name}/`, out) : e.isFile() ? (out.push({ name: `${prefix}${e.name}`, file: join(dir, e.name) }), undefined) : undefined,
    ),
  )
}

// Every local branch's reflog and origin's, by branch name (origin's "a" counts as a's). Nothing when there's no git
// folder or no logs.
export async function readReflogs(path: string): Promise<Reflogs> {
  const dirs = gitDirsOf(path)
  if (!dirs) return NO_REFLOGS
  const files: { name: string; file: string }[] = []
  const remote: { name: string; file: string }[] = []
  await Promise.all([filesUnder(join(dirs.common, 'logs/refs/heads'), '', files), filesUnder(join(dirs.common, 'logs/refs/remotes/origin'), '', remote)])
  const local = files.length
  files.push(...remote)
  const into: Reflogs = { old: new Map(), created: new Map(), mine: new Map() }
  const texts = await Promise.all(files.map((f) => readFile(f.file, 'utf8').catch(() => '')))
  files.forEach((f, i) => f.name !== 'HEAD' && addReflog(into, f.name, texts[i]!, i < local))
  return into
}
