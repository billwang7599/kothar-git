// Reading a space's git folders: which folders a chat's Git tab shows (targetsOf), and each one's state as git and gh
// tell it (repoState): its branch, upstream, base and changed files from git on this computer, and its pull request
// as the last Fetch found it (remote.ts; nothing here asks the remote or GitHub). Every git call goes through the
// Machine (host.run). Nothing here draws anything; checkout-card.ts puts a state into words.
import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import type { Checkout, ExtensionHost } from '@kothar/extension-api'
import { attributeKinds, DIFF_CONTEXT, generatedKind, PLAIN_NAMES } from './less-noise.ts'
import { countNewLines } from './new-lines.ts'
import { parseNumstat, type FileChange } from './numstat.ts'
import { gitDirsOf, rareKeyOf, refsSignature, type RareCache, type RareReads } from './rare-reads.ts'
import type { Group } from './review.ts'
import { refSha, repoSignature as repoSignatureOf } from './ref-files.ts'
import { stoppedOf, type Stopped } from './stopped.ts'

const GIT_TIMEOUT_MS = 30_000
// A review lists this many files of a group at first, and as many again with each Show more; a build folder an agent
// forgot to ignore can hold thousands.
export const FILES_MAX = 200


export type Run = ExtensionHost['run']


export type PrStatus = {
  number: number
  title: string
  state: string
  url: string
  checks?: 'passing' | 'failing' | 'running'
  // The commit it had as of the last Fetch (gh's headRefOid); none in what was kept before this was read.
  head?: string
}

// One git folder of a space: its checkout in the work folder, or the folder itself before the first message.
// label: the card's title, when the folder's name isn't enough (a worker's own checkout). about: a subagent's whole
// name, only when its title was cut short, for the title's hint.
// stands: a subagent's, where its work is: still going, waiting for the user's review, or kept for later.
// checkout.countFrom: a subagent's copy, where its own work starts (WorkerCheckoutDetail).
export type Target = { folder: string; path: string; checkout?: Checkout & { countFrom?: string }; label?: string; about?: string; stands?: 'working' | 'review' | 'kept' }

export type RepoState = {
  target: Target
  branch?: string
  // The commit checked out when no branch is (branch is then HEAD).
  detached?: string
  upstream?: string
  // Where the upstream is, from git's config: its remote ('.' when it's a local branch) and its full ref there.
  upstreamRemote?: string
  upstreamRef?: string
  ahead?: number
  behind?: number
  // What committed changes are counted against: the branch the checkout was made from, else the default branch.
  base?: string
  // The commit they're counted from: where base and HEAD meet, or a subagent's own start (countFrom) when Kothar
  // knows it, so work it sits on top of that isn't its own isn't counted.
  forkPoint?: string
  // What a push to origin under the branch's own name would send, when that's where Push goes (no upstream, a local
  // one, or one under another name): commits not on origin/<branch> (and the other way), or, when origin has no such
  // branch, commits on no origin branch at all.
  ownPush?: { ahead: number; behind: number }
  // The commit checked out, when there is one.
  head?: string
  // How many commits HEAD has that base hasn't, counted from base itself (not a subagent's own start), so a worktree
  // whose own work since its start is nothing still says it's ahead.
  aheadOfBase?: number
  remote?: boolean
  committed: FileChange[]
  uncommitted: FileChange[]
  pr?: PrStatus
  // A merge, rebase, cherry-pick or revert that stopped part way (stopped.ts).
  stopped?: Stopped
  error?: string
  // Not read from git: a subagent worktree the tab lists by name only, until it's on the part the tab reads.
  unread?: true
}

// A file's size and change time on disk ("gone" once deleted): cheap, and enough to tell it changed since it was shown.
export function seenOf(path: string, file: string): string {
  try {
    const s = statSync(join(path, file))
    return `${s.size}:${s.mtimeMs}`
  } catch {
    return 'gone'
  }
}

// GIT_OPTIONAL_LOCKS=0: reading never rewrites the index (git diff and status refresh it when they may), which would
// look like a change to the next read's fingerprint (ref-files.ts) and to anyone watching the repo. Locks a write needs
// are still taken.
const READ_ENV = { GIT_OPTIONAL_LOCKS: '0' }

export async function git(run: Run, cwd: string, args: string[], ok = [0]) {
  const result = await run('git', ['-C', cwd, ...args], { cwd, timeoutMs: GIT_TIMEOUT_MS, env: READ_ENV })
  if (!ok.includes(result.code ?? -1)) throw new Error(result.stderr.trim() || `git ${args[0]} failed`)
  return result.stdout
}

export const tryGit = (run: Run, cwd: string, args: string[]) => git(run, cwd, args).then((out) => out.trim(), () => undefined)

const NUMSTAT = ['diff', '--numstat', '-z', '--find-renames']

export function checksOf(rollup: unknown): PrStatus['checks'] {
  if (!Array.isArray(rollup) || !rollup.length) return undefined
  const states = rollup.map((c) => String(c?.conclusion || c?.state || c?.status || '').toUpperCase())
  if (states.some((s) => ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED'].includes(s))) {
    return 'failing'
  }
  if (states.some((s) => !['SUCCESS', 'NEUTRAL', 'SKIPPED', 'COMPLETED'].includes(s))) return 'running'
  return 'passing'
}

// A folder git can open: it holds .git, and a worktree's .git file still names an admin folder that exists. Sync and
// cheap, because it also decides whether the tab shows.
export function isRepo(path: string) {
  const dotGit = join(path, '.git')
  try {
    if (statSync(dotGit).isDirectory()) return true
    const gitdir = readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+)$/m)?.[1]?.trim()
    return !!gitdir && existsSync(resolve(path, gitdir))
  } catch {
    return false
  }
}

export function targetsOf(host: ExtensionHost, chatId: string): Target[] {
  const space = host.space(chatId)
  if (!space) return []
  // A checkout the cleanup removed stays in the space's record until its next message makes a new one. The Machine is
  // this computer for now, so the file system can tell.
  const checkouts = space.checkouts
    .filter((c) => isRepo(c.path))
    .map((checkout) => ({ folder: checkout.folder, path: checkout.path, checkout }))
  // Workers' own checkouts: a worker sees only its own; the space sees its own, then each worker's that's still there,
  // counted against the space's branch it merges into.
  const all = space.workerCheckouts ?? []
  const workers = all
    .filter((c) => isRepo(c.path))
    .map(({ worker, name, about, state, ...checkout }) => {
      // Kothar gives the subagent's short name (its own, else its task cut at a word); the hint has the rest when cut.
      const where = all.filter((c) => c.worker === worker).length > 1 ? ` in ${basename(checkout.folder)}` : ''
      return {
        folder: checkout.folder,
        path: checkout.path,
        checkout,
        label: `${name}${where}`,
        ...(about && { about }),
        stands: state,
        worker,
      }
    })
  const own = workers.filter((w) => w.worker === chatId)
  if (own.length) return own.map(({ worker: _, ...target }) => target)
  // A folder of the user's that went missing still shows, to say so.
  const waiting = space.folders
    .filter((f) => f.git && (!existsSync(f.path) || isRepo(f.path)) && !checkouts.some((c) => c.folder === f.path))
    .map((f) => ({ folder: f.path, path: f.path }))
  return [...checkouts, ...waiting, ...workers.map(({ worker: _, ...target }) => target)]
}

// Whether Push goes to the branch's upstream: one on a remote under the branch's own name. git's own push (simple)
// refuses an upstream under another name, as after `git switch -c feature origin/main`, and a local upstream ('.', a
// stack's parent) isn't on any remote.
export function pushesToUpstream(state: Pick<RepoState, 'branch' | 'upstream' | 'upstreamRemote' | 'upstreamRef'>) {
  return !!state.upstream && !!state.upstreamRemote && state.upstreamRemote !== '.' && state.upstreamRef === `refs/heads/${state.branch}`
}

// The counts for a push to origin under the branch's own name (see RepoState.ownPush). Against origin's branch, they
// only depend on the two commits, so they're kept by them.
async function ownPushOf(run: Run, path: string, branch: string, head: string, cache?: Map<string, Promise<unknown>>) {
  const there = `refs/remotes/origin/${branch}`
  const known = refSha(path, there)
  const exists = known === undefined ? !!(await tryGit(run, path, ['rev-parse', '--verify', '--quiet', there])) : known !== null
  if (exists) {
    const counts = async () => {
      const [behind, ahead] = ((await tryGit(run, path, ['rev-list', '--left-right', '--count', `${there}...HEAD`])) ?? '').split(/\s+/).map(Number)
      return Number.isFinite(ahead) && Number.isFinite(behind) ? { ahead: ahead!, behind: behind! } : undefined
    }
    return remembered(cache, known ? `ownPush\n${head}\n${known}` : undefined, counts)
  }
  const ahead = Number(await tryGit(run, path, ['rev-list', '--count', 'HEAD', '--not', '--remotes=origin']))
  return Number.isFinite(ahead) ? { ahead, behind: 0 } : undefined
}

async function defaultBranch(run: Run, cwd: string) {
  const head = await tryGit(run, cwd, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])
  if (head) return head
  for (const name of ['main', 'master']) {
    if (await tryGit(run, cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`])) return name
  }
  return undefined
}

// git's own words for a folder that isn't a repo, made plain.
export function errorText(message: string, path: string) {
  if (/not a git repository/i.test(message)) return `Not a git repository: ${path}`
  return message.replace(/^fatal: /, '')
}

// What one `git status --porcelain=v2 --branch` says: the commit and branch checked out, how far the upstream is, and
// which files are staged, changed since, untracked or unmerged. One process where the tab used to start six (the
// branch, the upstream's counts, the staged and unstaged names, the untracked files and the unmerged ones).
// head: undefined in a repo with no commits yet. branch: 'HEAD' when none is checked out, as rev-parse says it.
export type StatusRead = {
  head?: string
  branch: string
  ab?: { ahead: number; behind: number }
  staged: Set<string>
  unstaged: Set<string>
  untracked: string[]
  unmerged: string[]
}

// Splits off the first n space-separated fields; what's left is the path, which may hold spaces.
const fieldsOf = (record: string, n: number) => {
  let at = 0
  for (let i = 0; i < n; i++) at = record.indexOf(' ', at) + 1
  return { fields: record.slice(0, at - 1).split(' '), path: record.slice(at) }
}

export function parseStatus(out: string): StatusRead {
  const read: StatusRead = { branch: 'HEAD', staged: new Set(), unstaged: new Set(), untracked: [], unmerged: [] }
  const records = out.split('\0')
  for (let i = 0; i < records.length; i++) {
    const r = records[i]!
    if (!r) continue
    if (r.startsWith('# branch.oid ')) {
      const oid = r.slice('# branch.oid '.length)
      if (oid !== '(initial)') read.head = oid
    } else if (r.startsWith('# branch.head ')) {
      const name = r.slice('# branch.head '.length)
      read.branch = name === '(detached)' ? 'HEAD' : name
    } else if (r.startsWith('# branch.ab ')) {
      const [ahead, behind] = r.slice('# branch.ab '.length).split(' ').map((n) => Math.abs(Number(n)))
      if (Number.isFinite(ahead) && Number.isFinite(behind)) read.ab = { ahead: ahead!, behind: behind! }
    } else if (r[0] === '1' || r[0] === '2') {
      // 1 XY sub mH mI mW hH hI path; 2 has a score before the path, and the old path in the next record.
      const { fields, path } = fieldsOf(r, r[0] === '1' ? 8 : 9)
      const xy = fields[1] ?? '..'
      if (xy[0] !== '.') read.staged.add(path)
      if (xy[1] !== '.') read.unstaged.add(path)
      if (r[0] === '2') i++
    } else if (r[0] === 'u') {
      const { path } = fieldsOf(r, 10)
      read.unmerged.push(path)
      read.unstaged.add(path)
    } else if (r[0] === '?') read.untracked.push(r.slice(2))
  }
  read.untracked.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  return read
}

// The status, without taking git's index lock (and so without rewriting the index, which would look like a change).
export const statusOf = async (run: Run, path: string) =>
  parseStatus(await git(run, path, ['--no-optional-locks', 'status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all']))

// The counts with whitespace ignored, for files git -w still lists; the rest changed only in whitespace.
function withoutWhitespace(files: FileChange[], counted: FileChange[]): FileChange[] {
  const by = new Map(counted.map((f) => [f.path, f]))
  return files.map((f) => {
    if (f.binary || f.untracked) return f
    const w = by.get(f.path)
    return w ? { ...f, added: w.added, removed: w.removed } : { ...f, added: 0, removed: 0, whitespace: true }
  })
}

// The repo-wide reads under way, by repo and signature.
const repoReads = new Map<string, Promise<RareReads>>()

// The reads that rarely change, from the cache while git's files say they haven't (rare-reads.ts), else from git.
// The default branch and the remotes are the repo's, not the worktree's: read once for all its worktrees. HEAD comes
// from the status read with them, so it isn't asked here.
async function rareReads(run: Run, path: string, branch: string | undefined, cache?: RareCache): Promise<RareReads> {
  const signature = cache && refsSignature(path, branch)
  const key = rareKeyOf(path, branch)
  const kept = signature ? cache.get(key) : undefined
  if (kept && kept.signature === signature) return kept.reads
  const common = gitDirsOf(path)?.common
  const repoKey = common && `repo\n${common}`
  const repoSignature = common && signature !== undefined ? repoSignatureOf(path) : undefined
  const repoKept = repoKey && repoSignature ? cache?.get(repoKey) : undefined
  const shared = async (): Promise<RareReads> => {
    if (repoKept && repoKept.signature === repoSignature) return repoKept.reads
    // Worktrees of one repo read together ask git once.
    const under = repoKey && repoSignature ? repoReads.get(`${repoKey}\n${repoSignature}`) : undefined
    if (under) return under
    const reading = Promise.all([defaultBranch(run, path), tryGit(run, path, ['remote'])]).then(([defaultBase, remotes]) => {
      const reads = { defaultBase, remotes }
      if (cache && repoKey && repoSignature) cache.set(repoKey, { signature: repoSignature, reads })
      return reads
    })
    if (repoKey && repoSignature) {
      const id = `${repoKey}\n${repoSignature}`
      repoReads.set(id, reading)
      void reading.finally(() => repoReads.delete(id)).catch(() => undefined)
    }
    return reading
  }
  // Reads that don't depend on each other run together, so a big repo's tab waits for the slowest, not the sum.
  const [upstream, where, { defaultBase, remotes }] = await Promise.all([
    tryGit(run, path, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']),
    branch && branch !== 'HEAD' ? tryGit(run, path, ['for-each-ref', '--format=%(upstream:remotename)%00%(upstream:remoteref)', `refs/heads/${branch}`]) : undefined,
    shared(),
  ])
  const [upstreamRemote, upstreamRef] = (where ?? '').split('\0')
  const reads = { upstream, ...(upstream && upstreamRemote && upstreamRef && { upstreamRemote, upstreamRef }), defaultBase, remotes }
  if (cache && signature) cache.set(key, { signature, reads })
  return reads
}

// Where committed changes are counted from: where base and HEAD meet, or, for a subagent's copy, where its own work
// starts (countFrom), when that commit is still there. A copy moved on top of other work waiting for review then counts
// only its own; a report from before countFrom, or a start since rewritten away, counts from base as before.
async function forkPointOf(run: Run, path: string, base: string, countFrom?: string) {
  if (countFrom) {
    const own = await tryGit(run, path, ['merge-base', `${countFrom}^{commit}`, 'HEAD'])
    if (own) return own
  }
  return tryGit(run, path, ['merge-base', base, 'HEAD'])
}

// Reads that only depend on commits, which never change: kept by the commits they're about, so a worktree read again
// after an edit doesn't count its commits again. Shared by every repo; the oldest go past a few thousand.
export type ReadCaches = { rare?: RareCache; commits?: Map<string, Promise<unknown>> }
const KEPT_MAX = 4000
function remembered<T>(cache: Map<string, Promise<unknown>> | undefined, key: string | undefined, read: () => Promise<T>): Promise<T> {
  if (!cache || key === undefined) return read()
  const kept = cache.get(key)
  if (kept) return kept as Promise<T>
  const reading = read()
  cache.set(key, reading)
  // A read that failed is asked again next time.
  reading.catch(() => cache.get(key) === reading && cache.delete(key))
  if (cache.size > KEPT_MAX) cache.delete(cache.keys().next().value!)
  return reading
}

// The committed side: where the work starts, its numstat (and with -w) and how far HEAD is ahead of base.
type CommittedRead = { forkPoint?: string; committed?: string; committedW?: string; aheadOfBase?: string }
async function committedOf(run: Run, path: string, base: string, countFrom: string | undefined, hide: boolean): Promise<CommittedRead> {
  const forkPoint = await forkPointOf(run, path, base, countFrom)
  if (!forkPoint) return {}
  const [committed, committedW, aheadOfBase] = await Promise.all([
    git(run, path, [...NUMSTAT, forkPoint, 'HEAD']),
    hide ? git(run, path, [...NUMSTAT, '-w', forkPoint, 'HEAD']) : undefined,
    tryGit(run, path, ['rev-list', '--count', `${base}..HEAD`]),
  ])
  return { forkPoint, committed, ...(committedW !== undefined && { committedW }), ...(aheadOfBase !== undefined && { aheadOfBase }) }
}

// The names a state's fingerprint (ref-files.ts) watches: its branch, upstream, base and origin's branch of its name.
export const watchedNames = (state: Pick<RepoState, 'branch' | 'upstream' | 'base'>) => [state.branch, state.upstream, state.base, state.branch && state.branch !== 'HEAD' ? `origin/${state.branch}` : undefined]

export async function repoState(
  run: Run,
  target: Target,
  pr?: (branch: string) => Promise<PrStatus | undefined>,
  options: { whitespace?: boolean; rare?: RareCache; commits?: Map<string, Promise<unknown>> } = {},
) {
  const state: RepoState = { target, committed: [], uncommitted: [] }
  const { path } = target
  // The user's folder was moved or deleted. The Machine is this computer for now, so the file system can tell.
  if (!existsSync(path)) return { ...state, error: `Folder not found: ${path}` }
  const cache = options.commits
  try {
    const status = await statusOf(run, path)
    state.branch = status.branch
    const { upstream, upstreamRemote, upstreamRef, defaultBase, remotes } = await rareReads(run, path, state.branch, options.rare)
    // HEAD from the status just read: the rare reads may be from before a commit.
    const hasHead = status.head
    if (remotes) state.remote = true
    if (hasHead) state.head = hasHead
    if (state.branch === 'HEAD' && hasHead) state.detached = hasHead.slice(0, 7)
    state.upstream = upstream
    if (upstreamRemote && upstreamRef) Object.assign(state, { upstreamRemote, upstreamRef })
    const own = remotes && hasHead && state.branch !== 'HEAD' ? (pushesToUpstream(state) ? undefined : ownPushOf(run, path, state.branch, hasHead, cache)) : undefined
    if (state.upstream && status.ab) Object.assign(state, status.ab)
    const ownPush = await own
    if (ownPush) state.ownPush = ownPush
    const from = target.checkout?.from
    const base = from && from !== state.branch ? from : defaultBase
    const hide = options.whitespace === true
    const counting = hasHead && base && base !== state.branch
    const baseSha = counting ? refSha(path, base) : undefined
    const committedKey = baseSha ? `committed\n${hasHead}\n${baseSha}\n${base}\n${target.checkout?.countFrom ?? ''}\n${hide}` : undefined
    const [counted, tracked, trackedW, prStatus] = await Promise.all([
      counting ? remembered(cache, committedKey, () => committedOf(run, path, base, target.checkout?.countFrom, hide)) : ({} as CommittedRead),
      hasHead ? git(run, path, [...NUMSTAT, 'HEAD']) : '',
      hide && hasHead ? git(run, path, [...NUMSTAT, '-w', 'HEAD']) : undefined,
      pr && state.branch && state.branch !== 'HEAD' ? pr(state.branch) : undefined,
    ])
    if (base && counted.forkPoint && counted.committed !== undefined) {
      state.base = base
      state.forkPoint = counted.forkPoint
      const ahead = Number(counted.aheadOfBase)
      if (counted.aheadOfBase && Number.isFinite(ahead) && ahead > 0) state.aheadOfBase = ahead
      state.committed = parseNumstat(counted.committed)
      if (counted.committedW !== undefined) state.committed = withoutWhitespace(state.committed, parseNumstat(counted.committedW))
    }
    const added = status.untracked.map((file) => ({ path: file, untracked: true }))
    const inIndex = hasHead ? status.staged : new Set<string>()
    const changedSince = status.unstaged
    const stagedOf = (f: FileChange): FileChange => {
      if (!inIndex.has(f.path)) return f
      return { ...f, staged: changedSince.has(f.path) ? 'part' : 'all' }
    }
    const trackedFiles = parseNumstat(tracked).map(stagedOf)
    state.uncommitted = [...(trackedW === undefined ? trackedFiles : withoutWhitespace(trackedFiles, parseNumstat(trackedW))), ...added]
    for (const f of state.uncommitted) f.seen = seenOf(path, f.path)
    await countNewLines(path, state.uncommitted)
    const listed = [...new Set([...state.committed, ...state.uncommitted].map((f) => f.path))]
    // Which files .gitattributes marks generated: the same answer while HEAD, the attributes file and the list are.
    const attrsKey = listed.length && hasHead ? `attrs\n${path}\n${hasHead}\n${seenOf(path, '.gitattributes')}\n${listed.join('\0')}` : undefined
    const marked = await remembered(cache, attrsKey, () => attributeKinds(run, path, listed)).catch(() => new Set<string>())
    for (const files of [state.committed, state.uncommitted]) {
      for (const f of files) {
        const kind = generatedKind(f.path) ?? (marked.has(f.path) ? 'generated' : undefined)
        if (kind) f.generated = kind
      }
    }
    if (prStatus) state.pr = prStatus
    const stopped = await stoppedOf(run, path, status.unmerged)
    if (stopped) {
      state.stopped = stopped
      const conflicts = new Set(stopped.conflicts)
      for (const f of state.uncommitted) if (conflicts.has(f.path)) f.conflict = true
    }
  } catch (error) {
    state.error = errorText(error instanceof Error ? error.message : String(error), path)
  }
  return state
}



// whitespace: leave out changes only in whitespace (git diff -w).
export async function diffOf(run: Run, state: RepoState, group: Group, file: string, whitespace = false) {
  const { path } = state.target
  const change = state[group].find((f) => f.path === file)
  if (!change) return ''
  const flags = [`-U${DIFF_CONTEXT}`, ...(whitespace ? ['-w'] : [])]
  if (change.untracked) return git(run, path, [...PLAIN_NAMES, 'diff', ...flags, '--no-index', '--', '/dev/null', file], [0, 1])
  // A rename's diff needs both paths, or git sees only a new file.
  const paths = change.from ? [change.from, file] : [file]
  if (group === 'uncommitted') return git(run, path, [...PLAIN_NAMES, 'diff', ...flags, '--find-renames', 'HEAD', '--', ...paths])
  const forkPoint = state.forkPoint ?? (await git(run, path, ['merge-base', state.base!, 'HEAD'])).trim()
  return git(run, path, [...PLAIN_NAMES, 'diff', ...flags, '--find-renames', forkPoint, 'HEAD', '--', ...paths])
}

// A read's failure, as the pop-outs show it.
export const messageOf = (error: unknown, repo: string) => ({ error: errorText(error instanceof Error ? error.message : String(error), repo) })
