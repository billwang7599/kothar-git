// A repo's branches as stacks: each branch's parent is the nearest other branch below it on its first-parent line (as
// it is now, or as it was before it was amended or rebased: reflogs.ts), the branch the user declared it goes on
// (stack-order.ts), or the default branch. Built from three git reads per repo however many branches there are
// (for-each-ref, worktree list, one log over every tip) plus the reflog files, and kept until git's ref files say
// something moved. Work already in the default branch drops out: by ancestry at once, and squash- or rebase-merged
// work once squash-check.ts has looked (in the background, each tip once). Backups and finished subagent branches are
// set aside as hidden. Works offline: GitHub only adds to it (stack-view's gh extras), never decides it. The Machine is
// this computer for now, so the file system can tell whether refs changed, as rare-reads does.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { ExtensionHost } from '@kothar/extension-api'
import { gitDirsOf } from './rare-reads.ts'
import { NO_REFLOGS, readReflogs, type Reflogs } from './reflogs.ts'
import { checkSquashed, squashKey, verdictGeneration, verdictOf, type SquashCheck } from './squash-check.ts'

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
  // Commits origin's branch of the same name has that this one doesn't, when that's its upstream: a teammate's push, or
  // this branch's own older version after a restack. The push tells the two apart (push.ts).
  originBehind?: number
  // How origin's extra commits read, from this branch's reflog and the first-parent log already read (no git of its
  // own): 'own' when origin's tip is a version this branch once had (a restack or amend replaces it), else how many of
  // them sit above the last version it had ('foreign', so the push stops there). Unset when the log can't tell.
  originExtra?: { kind: 'own' } | { kind: 'foreign'; count: number }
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
  // The commit its own work is counted from, when that isn't its parent's tip: the older version of its parent it
  // still sits on.
  from?: string
  // It isn't on top of its parent as the parent is now, so it needs restacking before it goes in: 'behind' (it sits on
  // an older version of its parent: amended, rebased or moved on since), 'parent-done' (its parent was merged or
  // deleted on origin, so it goes on the default branch now), 'planned' (the user said it goes on its parent, and it
  // isn't there yet).
  restack?: 'behind' | 'parent-done' | 'planned'
  // Its parent is the one the user declared (stack-order.ts).
  declared?: boolean
  // How many commits it adds on top of its parent (first-parent line).
  adds: number
  // Its work is already in the default branch.
  merged: boolean
  // In the default branch by content only (squash- or rebase-merged), not by its commits.
  squashed?: boolean
  // Set aside unless asked for: a backup, or a subagent's branch whose work has moved on (built on, merged or gone).
  hidden?: 'backup' | 'subagent'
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
  // Single branches only on this computer: never pushed, with no other branch on them. None in a repo without origin.
  localOnly: Branch[]
  // Branches whose work is already in the default branch.
  merged: Branch[]
  // Branches deleted on origin (merged or closed there) whose work isn't known to be in the default branch.
  gone: Branch[]
  // Backups and finished subagent branches, set aside.
  hidden: Branch[]
  // Squash checks not done yet: once squash-check has looked, a new build drops what's merged.
  pending: SquashCheck[]
  // The default branch's tree, for the squash checks.
  baseTree?: string
  // Every branch by name.
  byName: Map<string, Branch>
}

// A ref as for-each-ref lists it: NUL between fields, one per line.
const REF_FORMAT = ['%(refname)', '%(objectname)', '%(committerdate:unix)', '%(upstream:short)', '%(upstream:track)', '%(symref)', '%(tree)', '%(subject)'].join('%00')

type Ref = { ref: string; sha: string; date: number; upstream: string; track: string; symref: string; tree?: string; subject: string }

export function parseRefs(out: string): Ref[] {
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [ref = '', sha = '', date = '0', upstream = '', track = '', symref = '', tree = '', ...subject] = line.split('\0')
      return { ref, sha, date: Number(date) || 0, upstream, track, symref, tree, subject: subject.join('\0') }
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
export type StackReads = {
  refs: Ref[]
  worktrees: Map<string, string>
  firstParents: Map<string, string | undefined>
  here?: string
  reflogs?: Reflogs
}

// Branch → the branch the user said it goes on ('' for the default branch). Per repo, from stack-order.ts.
export type StackOrder = Record<string, string>

export type BuildOptions = {
  order?: StackOrder
  // What squash-check knows about a check's key.
  verdict?: (key: string) => boolean | undefined
}

// Backups people (and agents, before a rebase) keep of a branch: backup/…, archive/…, …-backup, …-backup-2.
export const isBackup = (name: string) => /(^|\/)(backup|backups|archive|archived)[/_-]/i.test(name) || /[_-](backup|bak)(-\d+)?$/i.test(name)
// A branch Kothar made for a subagent's worktree.
export const isSubagentBranch = (name: string) => /^kothar-(subagent|worker)\//.test(name)

// What a branch's first-parent walk found: the branch below it and where it stopped.
type Walk = { parent?: Branch; from?: string; restack?: Branch['restack']; adds: number; boundary?: string; seen: string[] }

export function buildStacks(reads: StackReads, options: BuildOptions = {}): RepoStacks {
  const { refs, worktrees, firstParents } = reads
  const reflogs = reads.reflogs ?? NO_REFLOGS
  const originHead = refs.find((r) => r.ref === 'refs/remotes/origin/HEAD')?.symref.replace(/^refs\/remotes\//, '')
  const has = (ref: string) => refs.some((r) => r.ref === ref)
  const baseName =
    originHead?.replace(/^origin\//, '') ?? ['main', 'master'].find((n) => has(`refs/heads/${n}`) || has(`refs/remotes/origin/${n}`))
  const base = baseName && has(`refs/remotes/origin/${baseName}`) ? `origin/${baseName}` : baseName
  const baseRef = base ? refs.find((r) => r.ref === (base.startsWith('origin/') ? `refs/remotes/${base}` : `refs/heads/${base}`)) : undefined
  const byName = new Map<string, Branch>()
  const origin = new Map<string, Ref>()
  for (const r of refs) {
    const name = r.ref.match(/^refs\/remotes\/origin\/(.+)$/)?.[1]
    if (name && name !== 'HEAD' && !r.symref) origin.set(name, r)
  }
  // Walks origin's copy down its first parents to the newest commit this branch once pointed at here (its local reflog):
  // what's above it is someone else's. Stops after the commits origin is ahead by (and a few more), and says nothing when it can't tell.
  const extraOf = (tip: string, name: string, behind: number): Pick<Branch, 'originExtra'> => {
    let at: string | undefined = tip
    for (let above = 0; at && above <= behind + 2; above++) {
      if (reflogs.mine?.get(name)?.has(at)) return { originExtra: above ? { kind: 'foreign', count: above } : { kind: 'own' } }
      if (!firstParents.has(at)) return {}
      at = firstParents.get(at)
    }
    return {}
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
      ...(r.upstream === `origin/${name}` && behind && { originBehind: behind }),
      ...(r.upstream === `origin/${name}` && behind && remote && extraOf(remote.sha, name, behind)),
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
    // A tip the log didn't list is already in the default branch.
    if (!firstParents.has(b.tip)) b.merged = true
    if (isBackup(b.name) && !b.here) b.hidden = 'backup'
  }
  const branches = [...byName.values()]

  // The user's declared parents that still make sense: both branches exist, and '' (the default branch).
  const declared = new Map<string, string>()
  for (const [name, on] of Object.entries(options.order ?? {})) {
    if (byName.has(name) && name !== on && (on === '' || byName.has(on))) declared.set(name, on)
  }

  // Branches on one commit stand in a line: in the order the user declared, else the order they were made (reflogs),
  // else by name. tipsOf: commit → its branches, the lowest first.
  const madeAt = (b: Branch) => reflogs.created.get(b.name) ?? Number.POSITIVE_INFINITY
  const tipsOf = (set: Branch[]) => {
    const at = new Map<string, Branch[]>()
    for (const b of set) at.set(b.tip, [...(at.get(b.tip) ?? []), b])
    for (const list of at.values()) {
      if (list.length < 2) continue
      list.sort((a, b) => madeAt(a) - madeAt(b) || a.name.localeCompare(b.name))
      // A declared pair on the same commit: the one declared on the other goes right above it.
      for (let pass = 0; pass < list.length; pass++) {
        let moved = false
        for (const b of [...list]) {
          const on = declared.get(b.name)
          const i = list.indexOf(b)
          const j = on ? list.findIndex((x) => x.name === on) : -1
          if (j > i) {
            list.splice(i, 1)
            list.splice(j, 0, b)
            moved = true
          }
        }
        if (!moved) break
      }
    }
    return at
  }

  // Each branch walks down its first-parent line until it meets another branch's tip (its parent), a commit another
  // branch pointed at before (its parent, older), or leaves what the log listed (it reached the default branch).
  const walk = (b: Branch, tips: Map<string, Branch[]>, shown: Set<string>): Walk => {
    const same = tips.get(b.tip)
    const index = same ? same.indexOf(b) : -1
    if (same && index > 0) return { parent: same[index - 1]!, adds: 0, seen: [] }
    // The branch that pointed at a commit before, if it isn't b and its line doesn't still reach the commit's tip below.
    const olderOf = (at: string): Branch | undefined => {
      const owners = reflogs.old.get(at)
      if (!owners) return undefined
      for (const { name } of owners) {
        const p = byName.get(name)
        if (!p || p === b || !shown.has(name) || p.tip === at) continue
        // p was only moved back (a reset): its tip is still below on this line, so the walk will meet it there.
        let below = firstParents.get(at)
        let reaches = false
        while (below && firstParents.has(below)) {
          if (below === p.tip) {
            reaches = true
            break
          }
          below = firstParents.get(below)
        }
        if (!reaches) return p
      }
      return undefined
    }
    const seen = [b.tip]
    let at = firstParents.get(b.tip)
    let adds = 1
    while (at && firstParents.has(at)) {
      const below = tips.get(at)
      if (below) return { parent: below[below.length - 1]!, adds, seen }
      const older = olderOf(at)
      if (older) return { parent: older, from: at, restack: 'behind', adds, seen }
      seen.push(at)
      at = firstParents.get(at)
      adds++
    }
    return { adds, seen, ...(at && { boundary: at }) }
  }
  const apply = (b: Branch, w: Walk) => {
    b.adds = w.adds
    if (w.parent) b.parent = w.parent.name
    if (w.from) b.from = w.from
    if (w.restack) b.restack = w.restack
  }

  // First the branches people made: subagent branches aren't walked to, so one built on a subagent's work counts the
  // work as its own and the subagent's branch is done.
  const people = branches.filter((b) => !b.merged && !b.hidden && !isSubagentBranch(b.name))
  const shownPeople = new Set(people.map((b) => b.name))
  const peopleTips = tipsOf(people)
  const covered = new Set<string>()
  const boundaries = new Map<string, string>()
  for (const b of people) {
    const w = walk(b, peopleTips, shownPeople)
    apply(b, w)
    for (const sha of w.seen) covered.add(sha)
    if (w.boundary) boundaries.set(b.name, w.boundary)
  }
  // A subagent's branch is done once its work moved on: merged, gone from origin, or built on (or matched) by a
  // branch of the user's. One with work of its own still shows, as does the one this folder is on.
  for (const b of branches) {
    if (!isSubagentBranch(b.name) || b.here) continue
    if (b.merged || b.gone || covered.has(b.tip) || peopleTips.has(b.tip)) b.hidden = 'subagent'
  }
  const visible = branches.filter((b) => !b.merged && !b.hidden)
  const shown = new Set(visible.map((b) => b.name))
  const tips = tipsOf(visible)
  for (const b of branches) {
    if (b.merged || shownPeople.has(b.name)) continue
    const w = walk(b, tips, shown)
    apply(b, w)
    if (w.boundary) boundaries.set(b.name, w.boundary)
  }

  // Declared parents: a branch the user said goes on another sits there, unless git already has it on that one or
  // higher up the same line. Where git has it elsewhere it still needs moving: 'planned'.
  const chainHas = (from: string | undefined, name: string) => {
    for (let at = from, steps = 0; at && steps < 10_000; at = byName.get(at)?.parent, steps++) if (at === name) return true
    return false
  }
  for (const [name, on] of declared) {
    const b = byName.get(name)!
    if (b.merged || b.hidden) continue
    const target = on === '' ? undefined : byName.get(on)
    if (target && (target.merged || target.hidden)) continue
    const sameTip = target && target.tip === b.tip
    if (sameTip || (target ? chainHas(b.parent, target.name) : !b.parent)) {
      if (b.parent === (target?.name ?? undefined) || sameTip) b.declared = true
      continue
    }
    // Would put it under itself: leave git's order.
    if (target && chainHas(target.name, b.name)) continue
    b.parent = target?.name
    delete b.from
    b.restack = 'planned'
    b.declared = true
  }

  // Squash- and rebase-merged work: a branch on the default branch, or on a branch whose work is done, is checked by
  // content. What squash-check already knows drops out now; the rest waits in pending.
  const pending: SquashCheck[] = []
  const baseTip = baseRef?.sha
  const done = (p: Branch | undefined) => !!p && (p.merged || !!p.gone)
  const fromOf = (b: Branch) => b.from ?? (b.parent ? byName.get(b.parent)?.tip : boundaries.get(b.name))
  const keyOf = (b: Branch) => {
    const from = fromOf(b)
    return baseTip && from && from !== b.tip && b.restack !== 'planned' ? { key: squashKey(baseTip, from, b.tip), base: baseTip, from, tip: b.tip } : undefined
  }
  const live = () => branches.filter((b) => !b.merged && !b.hidden)
  if (baseTip) {
    const asked = new Set<string>()
    for (let round = 0; round < branches.length + 1; round++) {
      let changed = false
      for (const b of live()) {
        const parent = b.parent ? byName.get(b.parent) : undefined
        if (parent && !done(parent)) continue
        const check = keyOf(b)
        if (!check) continue
        const v = options.verdict?.(check.key)
        if (v) {
          b.merged = true
          b.squashed = true
          changed = true
        } else if (v === undefined && !asked.has(check.key)) {
          asked.add(check.key)
          pending.push(check)
          // The branches on it are likely next (a stack merged bottom up): checked in the same call.
          const children = (p: Branch) => live().filter((c) => c.parent === p.name)
          let level = children(b)
          for (let depth = 0; depth < 8 && level.length; depth++) {
            const next: Branch[] = []
            for (const c of level) {
              const k = keyOf(c)
              if (k && !asked.has(k.key) && options.verdict?.(k.key) === undefined) {
                asked.add(k.key)
                pending.push(k)
              }
              next.push(...children(c))
            }
            level = next.slice(0, 16)
          }
        }
      }
      if (!changed) break
    }
  }
  // A subagent's branch merged by content is done too.
  for (const b of branches) if (b.squashed && isSubagentBranch(b.name) && !b.here) b.hidden = 'subagent'

  // A branch whose parent is done goes on the default branch now.
  for (const b of branches) {
    const parent = b.parent ? byName.get(b.parent) : undefined
    if (!b.merged && parent && done(parent) && !b.restack) b.restack = 'parent-done'
  }

  const inStacks = branches.filter((b) => !b.merged && !b.hidden && !b.gone)
  const children = new Map<string, Branch[]>()
  for (const b of inStacks) if (b.parent) children.set(b.parent, [...(children.get(b.parent) ?? []), b])
  const standing = new Set(inStacks.map((b) => b.name))
  const roots = inStacks.filter((b) => !b.parent || !standing.has(b.parent))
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
    ...(baseRef?.tree && { baseTree: baseRef.tree }),
    stacks,
    singles: singles.sort(newestFirst),
    localOnly: localOnly.sort(newestFirst),
    merged: branches.filter((b) => b.merged && !b.hidden).sort(newestFirst),
    gone: branches.filter((b) => b.gone && !b.merged && !b.hidden).sort(newestFirst),
    hidden: branches.filter((b) => b.hidden).sort(newestFirst),
    pending,
    byName,
  }
}

async function git(run: Run, cwd: string, args: string[]) {
  const result = await run('git', ['-C', cwd, ...args], { cwd, timeoutMs: GIT_TIMEOUT_MS })
  if (result.code !== 0) throw new Error(result.stderr.trim() || `git ${args[0]} failed`)
  return result.stdout
}

// The default branch's short name as the git folder's files tell it, without a git call: origin's HEAD, else main or
// master, loose or packed. A guess for starting the log early; readStackReads checks it against for-each-ref.
export function guessBaseName(path: string): string | undefined {
  const dirs = gitDirsOf(path)
  if (!dirs) return undefined
  const { common } = dirs
  const read = (file: string) => {
    try {
      return readFileSync(join(common, file), 'utf8')
    } catch {
      return undefined
    }
  }
  const head = read('refs/remotes/origin/HEAD')?.match(/^ref: refs\/remotes\/origin\/(.+)$/m)?.[1]?.trim()
  if (head) return head
  const packed = read('packed-refs') ?? ''
  const has = (ref: string) => read(ref) !== undefined || packed.includes(` ${ref}\n`)
  return ['main', 'master'].find((n) => has(`refs/heads/${n}`) || has(`refs/remotes/origin/${n}`))
}

// A glob matching exactly one name for --branches= and --remotes= (a pattern without a glob character gets /* added).
const exactly = (name: string) => (/[*?[\]\\]/.test(name) || !name ? undefined : `${name.slice(0, -1)}[${name.slice(-1)}]`)

// The first-parent log of every branch here and on origin, less what's in the default branch: by globs, so it needs
// no ref list first and runs alongside for-each-ref.
const logByGlobs = (run: Run, path: string, baseName: string | undefined) => {
  const glob = baseName ? exactly(baseName) : undefined
  if (baseName && !glob) return undefined
  return git(run, path, ['log', '--first-parent', '--format=%H %P', '--branches', '--remotes=origin', ...(glob ? ['--not', `--branches=${glob}`, `--remotes=origin/${glob}`] : []), '--']).catch(() => '')
}

// Reads what a repo's stacks are built from: for-each-ref, the worktree list, the reflog files and the log of every
// branch's first-parent line, all at once. The log leaves out the default branch as guessed from the git folder's
// files; in the rare repo where for-each-ref says otherwise, it's read again.
export async function readStackReads(run: Run, path: string): Promise<StackReads> {
  const guess = guessBaseName(path)
  const early = logByGlobs(run, path, guess)
  const [refsOut, worktreesOut, reflogs, earlyLog] = await Promise.all([
    git(run, path, ['for-each-ref', `--format=${REF_FORMAT}`, 'refs/heads', 'refs/remotes/origin']),
    git(run, path, ['worktree', 'list', '--porcelain']).catch(() => ''),
    readReflogs(path).catch(() => NO_REFLOGS),
    early,
  ])
  const refs = parseRefs(refsOut)
  const worktrees = parseWorktrees(worktreesOut)
  // The folder's own branch: the worktree entry for this path, else none (detached or unborn).
  const here = [...worktrees].find(([, p]) => samePath(p, path))?.[0]
  const first = buildStacks({ refs, worktrees, firstParents: new Map(), ...(here && { here }) })
  const log = earlyLog !== undefined && first.baseName === guess ? earlyLog : await logByTips(run, path, refs, first)
  return { refs, worktrees, firstParents: parseFirstParents(log), reflogs, ...(here && { here }) }
}

// The same log by each branch's tip, once for-each-ref has named them.
async function logByTips(run: Run, path: string, refs: Ref[], first: RepoStacks) {
  const tips = [...new Set([...first.byName.values()].map((b) => b.tip))]
  if (!tips.length) return ''
  // What's in the default branch, here or on origin, isn't listed. Only refs that exist, or git refuses the whole log.
  const known = new Set(refs.map((r) => r.ref))
  const name = first.baseName
  const excluded = name ? [`refs/remotes/origin/${name}`, `refs/heads/${name}`].filter((r) => known.has(r)).map((r) => `^${r}`) : []
  return git(run, path, ['log', '--first-parent', '--format=%H %P', ...tips, ...excluded, '--']).catch(() => '')
}

// Reads a repo's stacks, with what squash-check already knows.
export async function readStacks(run: Run, path: string, order?: StackOrder): Promise<RepoStacks> {
  return buildStacks(await readStackReads(run, path), { ...(order && { order }), verdict: verdictOf })
}

// Reads a repo's stacks and runs their squash checks until none are left: what the pop-out shows once the background
// checks are done. For tests and measuring; the panels check in the background instead (settle).
export async function settledStacks(run: Run, path: string, order?: StackOrder): Promise<RepoStacks> {
  const reads = await readStackReads(run, path)
  let stacks = buildStacks(reads, { ...(order && { order }), verdict: verdictOf })
  for (let round = 0; round < 64 && stacks.pending.length && stacks.baseTree; round++) {
    await checkSquashed(run, path, stacks.baseTree, stacks.pending)
    stacks = buildStacks(reads, { ...(order && { order }), verdict: verdictOf })
  }
  return stacks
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

// Per repo folder, what the stacks are read from and the signature it was read under, with the stacks built from it
// for each declared order since squash-check last learned something; one read shared by every tab and pop-out of every
// chat that shows the repo, and by reads that start while one is under way.
export type StackCache = Map<string, { signature: string; reads: Promise<StackReads>; generation: number; built: Map<string, Promise<RepoStacks>> }>

const orderKey = (order: StackOrder | undefined) =>
  order
    ? Object.entries(order)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([a, b]) => `${a}\0${b}`)
        .join('\n')
    : ''

export function cachedStacks(run: Run, path: string, cache: StackCache, order?: StackOrder): Promise<RepoStacks> {
  const signature = allRefsSignature(path)
  let kept = cache.get(path)
  if (!kept || !signature || kept.signature !== signature) {
    const reads = readStackReads(run, path)
    kept = { signature: signature ?? '', reads, generation: verdictGeneration(), built: new Map() }
    if (signature) {
      const entry = kept
      cache.set(path, entry)
      reads.catch(() => cache.get(path) === entry && cache.delete(path))
    }
  }
  // squash-check learned something since: build again from the same reads.
  if (kept.generation !== verdictGeneration()) {
    kept.generation = verdictGeneration()
    kept.built.clear()
  }
  const key = orderKey(order)
  const found = kept.built.get(key)
  if (found) return found
  const built = kept.reads.then((reads) => buildStacks(reads, { ...(order && { order }), verdict: verdictOf }))
  kept.built.set(key, built)
  return built
}

// Runs a repo's pending squash checks, one run per repo at a time. Resolves true when it learned something, so the
// caller draws again (and the next build may hold the next level's checks).
const settling = new Map<string, Promise<boolean>>()
export function settle(run: Run, path: string, stacks: RepoStacks): Promise<boolean> {
  if (!stacks.pending.length || !stacks.baseTree) return Promise.resolve(false)
  const running = settling.get(path)
  if (running) return running.then(() => false)
  const before = verdictGeneration()
  const run1 = checkSquashed(run, path, stacks.baseTree, stacks.pending).then(
    () => verdictGeneration() !== before,
    () => false,
  )
  settling.set(path, run1)
  run1.finally(() => settling.get(path) === run1 && settling.delete(path))
  return run1
}
