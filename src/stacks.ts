// A repo's branches as stacks: each branch's parent is the nearest other branch below it on its first-parent line, or
// the default branch. Built from three git reads per repo however many branches there are (for-each-ref, worktree
// list, one log over every tip), and kept until git's ref files say something moved. Works offline: GitHub only adds
// to it (stack-view's gh extras), never decides it. The Machine is this computer for now, so the file system can tell
// whether refs changed, as rare-reads does.
import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { ExtensionHost } from '@kothar/extension-api'
import { gitDirsOf } from './rare-reads.ts'

type Run = ExtensionHost['run']
const GIT_TIMEOUT_MS = 30_000

// One branch, local or only on origin, by its short name ("ux/stack-cards-model").
export type Branch = {
  name: string
  // The commit it points at: the local branch's when there is one, else origin's.
  tip: string
  // Committer time of the tip, in seconds.
  date: number
  subject: string
  local: boolean
  // origin has a branch of the same name.
  pushed: boolean
  // Commits the local branch has that its upstream hasn't, and the other way round ("[ahead 2, behind 1]").
  ahead?: number
  behind?: number
  // Its upstream was deleted on origin (often: merged there).
  gone?: boolean
  // The repo has no origin, so there's nowhere to push it: nothing says it isn't pushed.
  noRemote?: boolean
  // The folder it's checked out in, when a worktree (or the repo itself) has it.
  worktree?: string
  // Checked out in the folder the stacks were read from.
  here?: boolean
  // The branch below it, or undefined when it sits on the default branch.
  parent?: string
  // How many commits it adds on top of its parent (first-parent line).
  adds: number
  // Its tip is already in the default branch.
  merged: boolean
}

// Branches that build on each other, from the one on top down to the one on the default branch. A fork (two branches
// on the same one) stays one stack; top lists them newest first, so its first is the newest work.
export type Stack = { key: string; branches: Branch[]; newest: number }

export type RepoStacks = {
  // The default branch as git names it for the reads ("origin/main" or "main"), and its short name.
  base?: string
  baseName?: string
  // Stacks of two or more branches, newest first.
  stacks: Stack[]
  // Branches that stand alone on the default branch, newest first.
  singles: Branch[]
  // Single branches only on this Mac: never pushed, with no other branch on them. None in a repo without origin.
  localOnly: Branch[]
  // Branches whose tip is already in the default branch.
  merged: Branch[]
  // Every branch by name.
  byName: Map<string, Branch>
}

// A ref as for-each-ref lists it: NUL between fields, one per line.
const REF_FORMAT = ['%(refname)', '%(objectname)', '%(committerdate:unix)', '%(upstream:short)', '%(upstream:track)', '%(symref)', '%(subject)'].join('%00')

type Ref = { ref: string; sha: string; date: number; upstream: string; track: string; symref: string; subject: string }

export function parseRefs(out: string): Ref[] {
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [ref = '', sha = '', date = '0', upstream = '', track = '', symref = '', ...subject] = line.split('\0')
      return { ref, sha, date: Number(date) || 0, upstream, track, symref, subject: subject.join('\0') }
    })
}

// git worktree list --porcelain: branch → its folder.
export function parseWorktrees(out: string): Map<string, string> {
  const by = new Map<string, string>()
  for (const entry of out.split('\n\n')) {
    const path = entry.match(/^worktree (.+)$/m)?.[1]
    const branch = entry.match(/^branch refs\/heads\/(.+)$/m)?.[1]
    if (path && branch) by.set(branch, path)
  }
  return by
}

const trackOf = (track: string) => ({
  ahead: Number(track.match(/ahead (\d+)/)?.[1] ?? 0),
  behind: Number(track.match(/behind (\d+)/)?.[1] ?? 0),
  gone: track === '[gone]',
})

// git log --first-parent --format='%H %P': commit → its first parent (undefined at the edge of what was listed).
export function parseFirstParents(out: string): Map<string, string | undefined> {
  const parents = new Map<string, string | undefined>()
  for (const line of out.split('\n')) {
    const [sha, first] = line.trim().split(' ')
    if (sha) parents.set(sha, first)
  }
  return parents
}

// The pieces read from git, so the building can be tested without a repo.
export type StackReads = { refs: Ref[]; worktrees: Map<string, string>; firstParents: Map<string, string | undefined>; here?: string }

// Which branch's tip is a commit, for the walk: several branches can share one.
function tipsOf(branches: Branch[]) {
  const at = new Map<string, Branch[]>()
  for (const b of branches) at.set(b.tip, [...(at.get(b.tip) ?? []), b])
  for (const list of at.values()) list.sort((a, b) => a.name.localeCompare(b.name))
  return at
}

export function buildStacks(reads: StackReads): RepoStacks {
  const { refs, worktrees, firstParents } = reads
  const originHead = refs.find((r) => r.ref === 'refs/remotes/origin/HEAD')?.symref.replace(/^refs\/remotes\//, '')
  const has = (ref: string) => refs.some((r) => r.ref === ref)
  const baseName =
    originHead?.replace(/^origin\//, '') ?? ['main', 'master'].find((n) => has(`refs/heads/${n}`) || has(`refs/remotes/origin/${n}`))
  const base = baseName && has(`refs/remotes/origin/${baseName}`) ? `origin/${baseName}` : baseName
  const byName = new Map<string, Branch>()
  const origin = new Map<string, Ref>()
  for (const r of refs) {
    const name = r.ref.match(/^refs\/remotes\/origin\/(.+)$/)?.[1]
    if (name && name !== 'HEAD' && !r.symref) origin.set(name, r)
  }
  // A repo with nothing from origin (none set up, or never fetched) has nowhere to push to.
  const hasOrigin = !!originHead || origin.size > 0
  for (const r of refs) {
    const name = r.ref.match(/^refs\/heads\/(.+)$/)?.[1]
    if (!name || name === baseName) continue
    const remote = origin.get(name)
    const { ahead, behind, gone } = trackOf(r.track)
    byName.set(name, {
      name,
      tip: r.sha,
      date: r.date,
      subject: r.subject,
      local: true,
      pushed: !!remote,
      ...(r.upstream && { ahead, behind }),
      // Without an upstream set, a branch whose origin copy differs is still ahead or behind; say so plainly.
      ...(!r.upstream && remote && remote.sha !== r.sha && { ahead: 1 }),
      ...(gone && { gone }),
      ...(!hasOrigin && { noRemote: true }),
      adds: 0,
      merged: false,
    })
  }
  for (const [name, r] of origin) {
    if (name === baseName || byName.has(name)) continue
    byName.set(name, { name, tip: r.sha, date: r.date, subject: r.subject, local: false, pushed: true, adds: 0, merged: false })
  }
  for (const b of byName.values()) {
    const where = worktrees.get(b.name)
    if (where) b.worktree = where
    if (reads.here && b.name === reads.here) b.here = true
  }
  const branches = [...byName.values()]
  const tips = tipsOf(branches)
  // Each branch walks down its first-parent line until it meets another branch's tip (its parent) or leaves what the
  // log listed (it reached the default branch). A tip the log didn't list is already in the default branch.
  for (const b of branches) {
    if (!firstParents.has(b.tip)) {
      b.merged = true
      continue
    }
    // Branches on one commit: each sits on the one before it by name, so they read as one line, not a tie.
    const same = tips.get(b.tip)!
    const index = same.indexOf(b)
    if (index > 0) {
      b.parent = same[index - 1]!.name
      continue
    }
    let at = firstParents.get(b.tip)
    let adds = 1
    while (at && firstParents.has(at)) {
      const below = tips.get(at)
      if (below) {
        b.parent = below[below.length - 1]!.name
        break
      }
      at = firstParents.get(at)
      adds++
    }
    b.adds = adds
  }
  const live = branches.filter((b) => !b.merged)
  const children = new Map<string, Branch[]>()
  for (const b of live) if (b.parent) children.set(b.parent, [...(children.get(b.parent) ?? []), b])
  const roots = live.filter((b) => !b.parent || !byName.get(b.parent) || byName.get(b.parent)!.merged)
  const stacks: Stack[] = []
  const singles: Branch[] = []
  const localOnly: Branch[] = []
  for (const root of roots) {
    // Top first: newest fork's line above the older ones', each line from its top down.
    const order: Branch[] = []
    const visit = (b: Branch) => {
      order.push(b)
      const kids = [...(children.get(b.name) ?? [])].sort((x, y) => newestIn(x) - newestIn(y) || x.name.localeCompare(y.name))
      kids.forEach(visit)
    }
    const newestIn = (b: Branch): number => Math.max(b.date, ...(children.get(b.name) ?? []).map(newestIn))
    visit(root)
    order.reverse()
    if (order.length > 1) stacks.push({ key: root.name, branches: order, newest: newestIn(root) })
    else if (hasOrigin && !root.pushed && !root.here && !root.worktree) localOnly.push(root)
    else singles.push(root)
  }
  const newestFirst = (a: Branch, b: Branch) => b.date - a.date || a.name.localeCompare(b.name)
  stacks.sort((a, b) => b.newest - a.newest || a.key.localeCompare(b.key))
  return {
    ...(base && { base, baseName }),
    stacks,
    singles: singles.sort(newestFirst),
    localOnly: localOnly.sort(newestFirst),
    merged: branches.filter((b) => b.merged).sort(newestFirst),
    byName,
  }
}

async function git(run: Run, cwd: string, args: string[]) {
  const result = await run('git', ['-C', cwd, ...args], { cwd, timeoutMs: GIT_TIMEOUT_MS })
  if (result.code !== 0) throw new Error(result.stderr.trim() || `git ${args[0]} failed`)
  return result.stdout
}

// Reads a repo's stacks: for-each-ref and the worktree list together, then one log over every branch's tip.
export async function readStacks(run: Run, path: string): Promise<RepoStacks> {
  const [refsOut, worktreesOut] = await Promise.all([
    git(run, path, ['for-each-ref', `--format=${REF_FORMAT}`, 'refs/heads', 'refs/remotes/origin']),
    git(run, path, ['worktree', 'list', '--porcelain']).catch(() => ''),
  ])
  const refs = parseRefs(refsOut)
  const worktrees = parseWorktrees(worktreesOut)
  // The folder's own branch: the worktree entry for this path, else none (detached or unborn).
  const here = [...worktrees].find(([, p]) => samePath(p, path))?.[0]
  const first = buildStacks({ refs, worktrees, firstParents: new Map(), ...(here && { here }) })
  const tips = [...new Set([...first.byName.values()].map((b) => b.tip))]
  if (!tips.length) return first
  // What's in the default branch, here or on origin, isn't listed. Only refs that exist, or git refuses the whole log.
  const known = new Set(refs.map((r) => r.ref))
  const name = first.baseName
  const excluded = name ? [`refs/remotes/origin/${name}`, `refs/heads/${name}`].filter((r) => known.has(r)).map((r) => `^${r}`) : []
  const log = await git(run, path, ['log', '--first-parent', '--format=%H %P', ...tips, ...excluded, '--']).catch(() => '')
  return buildStacks({ refs, worktrees, firstParents: parseFirstParents(log), ...(here && { here }) })
}

const samePath = (a: string, b: string) => a.replace(/\/+$/, '') === b.replace(/\/+$/, '')

const statOf = (file: string) => {
  try {
    const s = statSync(file)
    return `${s.mtimeMs}:${s.size}:${s.ino}`
  } catch {
    return '-'
  }
}

// Every folder under refs/heads and refs/remotes/origin: git writes a ref by renaming a lock file into its folder, so
// a created, moved or deleted branch changes that folder's mtime.
function dirStats(dir: string, out: string[]) {
  out.push(statOf(dir))
  let entries: import('node:fs').Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) if (e.isDirectory()) dirStats(join(dir, e.name), out)
}

// A fingerprint of every git file the stacks come from: refs, packed refs, the config, HEAD and each worktree's HEAD.
// undefined when there's no git folder to look at, which keeps nothing.
export function allRefsSignature(path: string): string | undefined {
  const dirs = gitDirsOf(path)
  if (!dirs) return undefined
  const { own, common } = dirs
  const out = [statOf(join(own, 'HEAD')), statOf(join(common, 'HEAD')), statOf(join(common, 'packed-refs')), statOf(join(common, 'config'))]
  dirStats(join(common, 'refs/heads'), out)
  dirStats(join(common, 'refs/remotes/origin'), out)
  const worktrees = join(common, 'worktrees')
  out.push(statOf(worktrees))
  try {
    for (const name of readdirSync(worktrees)) out.push(statOf(join(worktrees, name, 'HEAD')))
  } catch {}
  return out.join('|')
}

// Per repo folder, the stacks and the signature they were read under; one read shared by every tab and pop-out of
// every chat that shows the repo, and by reads that start while one is under way.
export type StackCache = Map<string, { signature: string; stacks: Promise<RepoStacks> }>

export function cachedStacks(run: Run, path: string, cache: StackCache): Promise<RepoStacks> {
  const signature = allRefsSignature(path)
  const kept = cache.get(path)
  if (kept && signature && kept.signature === signature) return kept.stacks
  const stacks = readStacks(run, path)
  if (signature) {
    cache.set(path, { signature, stacks })
    stacks.catch(() => cache.get(path)?.stacks === stacks && cache.delete(path))
  }
  return stacks
}
