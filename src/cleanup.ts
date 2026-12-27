import { existsSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import type { Checkout, ExtensionHost, SpaceDetail } from '@kothar/extension-api'
import { gitDirsOf } from './rare-reads.ts'
import { READ_ENV } from './repo-state.ts'
import { headBranchOf, mergeSignature, refSha, worktreesSignature } from './ref-files.ts'

// Removing a space's checkout once its work is merged, and other worktrees an agent made in the space's work folder.
// The checkout's folder is the user's own checkout and is never touched; a checkout with any uncommitted or untracked
// file, or an ignored .env, stays. A branch is deleted only while it still points at the commit found merged, so work
// made after the check (or after its pull request merged) is never lost. The core makes a fresh checkout at the space's next message. The core still removes a deleted space's
// checkouts itself, since it made them (design rule 10); only this optional cleanup of merged work lives here. The
// Machine is this computer for now, so the file system can tell what exists.

type Run = ExtensionHost['run']
const GIT_TIMEOUT_MS = 30_000

// What the user's last Fetch found about a worktree's branch's pull request (remote.ts). The cleanup never asks GitHub
// or the remote itself: Kothar sends nothing on its own, so it goes by what's already on this computer. head: the commit
// the pull request had then (gh's headRefOid); one kept before that was read has none, and isn't taken as merged.
export type KnownPr = (path: string, branch: string) => { number: number; state: string; head?: string } | undefined

// branchKept: the checkout went but its branch stays (checked out elsewhere, or it moved since the check). ignored: the
// ignored files and folders that went with it, as git status names them.
export type Cleanup =
  | { removed: true; branch: string; reason: string; branchKept?: true; ignored?: string[] }
  | { removed: false; why: string }

async function git(run: Run, cwd: string, args: string[], timeoutMs = GIT_TIMEOUT_MS) {
  const result = await run('git', ['-C', cwd, ...args], { cwd, timeoutMs, env: READ_ENV })
  if (result.code !== 0) throw new Error(result.stderr.trim() || `git ${args[0]} failed`)
  return result.stdout.trim()
}

const tryGit = (run: Run, cwd: string, args: string[]) =>
  git(run, cwd, args).then(
    (out) => out,
    () => undefined,
  )

const isAncestor = async (run: Run, cwd: string, commit: string, of: string) =>
  (await run('git', ['-C', cwd, 'merge-base', '--is-ancestor', commit, of], { cwd, timeoutMs: GIT_TIMEOUT_MS }))
    .code === 0

const within = (inner: string, outer: string) => inner.startsWith(outer.replace(/\/?$/, '/'))

// What a branch points at: from git's files when they can tell, else from git.
const tipOf = async (run: Run, cwd: string, branch: string) => {
  const file = refSha(cwd, `refs/heads/${branch}`)
  if (file !== undefined) return file ?? undefined
  return tryGit(run, cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`])
}

// A worktree's files as git status sees them, ignored ones too (git lists an ignored folder once, without going into it,
// so node_modules costs nothing more): changed says it has work of its own, env that an ignored .env would go with it,
// ignored the rest that would. =matching, since plain --ignored names only the folder when a .env is all it holds; a
// folder that's ignored itself is looked in for a .env at its top. undefined when git status fails.
const ENV = /(^|\/)\.env(\.[^/]*)?$/
export async function filesOf(run: Run, path: string) {
  const out = await tryGit(run, path, ['status', '--porcelain', '-z', '--ignored=matching'])
  if (out === undefined) return undefined
  const ignored: string[] = []
  let changed = false
  for (const entry of out.split('\0')) {
    if (!entry) continue
    if (entry.startsWith('!! ')) ignored.push(entry.slice(3))
    else if (/^[ MADRCU?!]{2} /.test(entry)) changed = true
  }
  return { changed, env: ignored.some((f) => ENV.test(f.replace(/\/$/, '')) || (f.endsWith('/') && existsSync(join(path, f, '.env')))), ignored }
}
const keepWhy = (files: { changed: boolean; env: boolean }) => (files.changed ? 'uncommitted changes' : files.env ? 'has a .env file' : undefined)

// Deletes a branch only while it still points at the commit that was checked, and isn't checked out anywhere: the
// rest of git branch -D, without its gap (it deletes whatever the tip is by then). safe: git branch -d's check too,
// that its work is in its upstream or the folder's HEAD, so git keeps a squash-merged one. Its config goes as -D's does.
async function deleteBranchAt(run: Run, folder: string, branch: string, tip: string, safe = false) {
  const ref = `refs/heads/${branch}`
  const now = await tryGit(run, folder, ['for-each-ref', '--format=%(objectname)%00%(worktreepath)', ref])
  const [sha, where] = (now ?? '').split('\0')
  if (sha !== tip || where) return false
  if (safe) return (await tryGit(run, folder, ['branch', '-d', branch])) !== undefined
  if ((await tryGit(run, folder, ['update-ref', '-d', ref, tip])) === undefined) return false
  await tryGit(run, folder, ['config', '--remove-section', `branch.${branch}`])
  return true
}

// What earlier sweeps found, kept between them with a fingerprint of the git files each answer came from
// (ref-files.ts): while those are as they were, so is the answer, and no git is asked. A space with hundreds of
// worktrees sweeps after every turn, and almost always nothing has moved. verdicts: per worktree and branch, why it
// counts as merged (undefined: it doesn't), and its upstream, so the next fingerprint covers that ref too; sure once
// the fingerprint covered that upstream and the branch's files didn't move while git listed the upstreams. lists: per
// repo, its worktree list. upstreams: per repo, each branch's upstream as last listed.
type Verdict = { signature: string; upstream?: string; reason?: string; tip?: string; kept?: string; sure: boolean }
export type SweepMemo = {
  verdicts: Map<string, Verdict>
  lists: Map<string, { signature: string; listed: string | undefined }>
  upstreams: Map<string, Map<string, string | undefined>>
}
export const createSweepMemo = (): SweepMemo => ({ verdicts: new Map(), lists: new Map(), upstreams: new Map() })

// One sweep's reads, each once a repo however many worktrees share it: its branches' upstreams, and its default branch.
// steady: per branch, its files' fingerprint (mergeSignature) when they were the same just before and just after the
// listing, so the listing surely went by them.
type Upstream = { ref: string; gone: boolean }
type Upstreams = { branches: Map<string, Upstream>; steady: Map<string, string> }
export type Sweep = { memo: SweepMemo; upstreams: Map<string, Promise<Upstreams | undefined>>; bases: Map<string, Promise<string | undefined>> }
export const newSweep = (memo: SweepMemo = createSweepMemo()): Sweep => ({ memo, upstreams: new Map(), bases: new Map() })

const repoOf = (cwd: string) => gitDirsOf(cwd)?.common ?? cwd

const once = <T>(cache: Map<string, Promise<T>>, key: string, read: () => Promise<T>) => {
  let reading = cache.get(key)
  if (!reading) cache.set(key, (reading = read()))
  return reading
}

// Every local branch's upstream, and whether it's gone (git's [gone]: set, but no such ref here), from one listing of
// the repo's branches and remote refs. %(upstream:track) would also count each branch's commits ahead and behind,
// which over hundreds of branches costs far more than comparing names.
const upstreamsOf = (run: Run, cwd: string, sweep: Sweep) =>
  once(sweep.upstreams, repoOf(cwd), async (): Promise<Upstreams | undefined> => {
    const last = sweep.memo.upstreams.get(repoOf(cwd)) ?? new Map<string, string | undefined>()
    const filesOf = (branch: string, upstream: string | undefined) => mergeSignature(cwd, [`refs/heads/${branch}`, upstream])
    const before = new Map([...last].map(([branch, upstream]) => [branch, filesOf(branch, upstream)]))
    const listed = await tryGit(run, cwd, ['for-each-ref', '--format=%(refname)%00%(upstream)', 'refs/heads', 'refs/remotes'])
    if (listed === undefined) return undefined
    const refs = new Set<string>()
    const upstreams = new Map<string, string>()
    for (const line of listed.split('\n')) {
      const [ref, upstream] = line.split('\0')
      if (!ref) continue
      refs.add(ref)
      if (upstream && ref.startsWith('refs/heads/')) upstreams.set(ref.slice('refs/heads/'.length), upstream)
    }
    const steady = new Map<string, string>()
    const now = new Map<string, string | undefined>()
    for (const ref of refs) {
      if (!ref.startsWith('refs/heads/')) continue
      const branch = ref.slice('refs/heads/'.length)
      const upstream = upstreams.get(branch)
      now.set(branch, upstream)
      const after = filesOf(branch, upstream)
      if (after !== undefined && after === before.get(branch)) steady.set(branch, after)
    }
    sweep.memo.upstreams.set(repoOf(cwd), now)
    return { branches: new Map([...upstreams].map(([branch, ref]): [string, Upstream] => [branch, { ref, gone: !refs.has(ref) }])), steady }
  })

// The answer to ask, unless an earlier sweep asked it of the same git files. The fingerprint is taken before asking, so
// a ref that moves meanwhile has the next sweep ask again; so does an answer from upstreams listed while the branch's
// files moved (another space's Fetch during this sweep). A branch gone upstream that doesn't count as merged is asked
// again every time, since whether it's on the remote's branches rests on every remote ref.
// The answer is why the branch counts as merged, with the commit that was checked (tip), or why it doesn't (kept).
type Merged = { reason?: string; tip?: string; kept?: string }
async function remembered(sweep: Sweep, key: string, cwd: string, branch: string, pr: { number: number; state: string; head?: string } | undefined, ask: () => Promise<Merged>): Promise<Merged> {
  const kept = sweep.memo.verdicts.get(key)
  const files = mergeSignature(cwd, [`refs/heads/${branch}`, kept?.upstream])
  const before = files && `${files}|${pr ? `${pr.number}:${pr.state}:${pr.head ?? ''}` : ''}`
  if (kept?.sure && before !== undefined && kept.signature === before) return { ...(kept.reason && { reason: kept.reason, tip: kept.tip }), ...(kept.kept && { kept: kept.kept }) }
  const answer = await ask()
  const read = await sweep.upstreams.get(repoOf(cwd))
  const upstream = read?.branches.get(branch)
  if (!files || before === undefined || (!answer.reason && !answer.kept && upstream?.gone)) {
    sweep.memo.verdicts.delete(key)
    return answer
  }
  // Without a listing (its pull request merged), the fingerprint alone; with one, it must have gone by these files.
  const sure = upstream?.ref === kept?.upstream && (!read || read.steady.get(branch) === files)
  sweep.memo.verdicts.set(key, { signature: before, ...(upstream && { upstream: upstream.ref }), ...(answer.reason && { reason: answer.reason, tip: answer.tip }), ...(answer.kept && { kept: answer.kept }), sure })
  return answer
}

// Why the branch counts as merged, or undefined. Its pull request merged, as of the last Fetch, comes first, since a
// squash merge leaves the branch's commits off the default branch. Without one, git alone, from the refs already here
// (the last fetch's, the user's or an agent's): the branch was pushed, its upstream has gone (deleted on merge) and its
// tip is on the remote's default branch. A branch never pushed doesn't count, so a fresh checkout that is still level
// with its base isn't taken for merged.
// One sweep reads the repo's upstreams and default branch once for all its worktrees, and asks no git at all for a
// branch whose files haven't changed since the last sweep.
// Its pull request counts only while the branch is still at the commit that was merged: a commit made after keeps it
// (kept says so). Either way, tip is the commit that was checked, and only that is ever deleted.
export async function mergedAt(run: Run, cwd: string, branch: string, known?: KnownPr, sweep: Sweep = newSweep()): Promise<Merged> {
  const pr = known?.(cwd, branch)
  return remembered(sweep, `merged\n${cwd}\n${branch}`, cwd, branch, pr, async () => {
    if (pr?.state === 'MERGED' && pr.head) {
      const tip = await tipOf(run, cwd, branch)
      if (tip === pr.head) return { reason: `its pull request #${pr.number} was merged`, tip }
      if (tip) return { kept: 'has commits since its pull request merged' }
    }
    if (!(await upstreamsOf(run, cwd, sweep))?.branches.get(branch)?.gone) return {}
    const base = await once(sweep.bases, repoOf(cwd), () => tryGit(run, cwd, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']))
    const tip = base && (await tipOf(run, cwd, branch))
    if (!base || !tip || !(await isAncestor(run, cwd, tip, base))) return {}
    return { reason: `it was merged into ${base}`, tip }
  })
}
export const mergedReason = async (...args: Parameters<typeof mergedAt>) => (await mergedAt(...args)).reason

// stillIdle: asked again right before removing, since a message may have started the space meanwhile.
export async function cleanupCheckout(
  run: Run,
  checkout: Checkout,
  workDir: string | undefined,
  stillIdle: () => boolean = () => true,
  known?: KnownPr,
  sweep: Sweep = newSweep(),
): Promise<Cleanup> {
  const { folder, path } = checkout
  if (path === folder || !workDir || !within(path, workDir)) {
    return { removed: false, why: 'not a checkout of the space' }
  }
  // What the agent has checked out now, which may be a branch of its own rather than the one Kothar made: from the
  // HEAD file, and whether it's merged before whether it's clean, so a sweep with nothing new asks no git.
  const fromFile = headBranchOf(path)
  const branch = fromFile === undefined ? await tryGit(run, path, ['symbolic-ref', '--quiet', '--short', 'HEAD']) : fromFile
  if (!branch) return { removed: false, why: 'no branch checked out' }
  const { reason, tip, kept } = await mergedAt(run, path, branch, known, sweep)
  if (!reason || !tip) return { removed: false, why: kept ?? 'not merged' }
  const files = await filesOf(run, path)
  if (!files) return { removed: false, why: 'git status failed' }
  const why = keepWhy(files)
  if (why) return { removed: false, why }
  // The branch Kothar made goes too when it holds nothing the merged branch doesn't.
  const madeTip = checkout.branch !== branch ? await tipOf(run, path, checkout.branch) : undefined
  const made = !!madeTip && (await isAncestor(run, path, madeTip, tip))
  if (!stillIdle()) return { removed: false, why: 'in use by a running chat' }
  // Without --force, git itself refuses a worktree that changed since the status above. With the user's folder moved
  // or deleted, there's no repo to ask, and the checkout stays too.
  try {
    await git(run, folder, ['worktree', 'remove', path])
  } catch (error) {
    return { removed: false, why: `git kept it: ${error instanceof Error ? error.message : String(error)}` }
  }
  const deleted = await deleteBranchAt(run, folder, branch, tip)
  if (made) await deleteBranchAt(run, folder, checkout.branch, madeTip)
  return { removed: true, branch, reason, ...(!deleted && { branchKept: true as const }), ...(files.ignored.length && { ignored: files.ignored }) }
}

const realOr = (path: string) => {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

// Removes worktrees in the space's work folder that aren't its own checkouts (an agent's `git worktree add`), once
// their branch is merged and gone upstream, they have nothing uncommitted, and the space is still idle. One repo at a
// time; returns the paths it removed. A worktree git won't remove stays, and doesn't stop the others.
export async function cleanupStrayWorktrees(
  run: Run,
  space: Pick<SpaceDetail, 'workDir' | 'checkouts'>,
  stillIdle: () => boolean = () => true,
  sweep: Sweep = newSweep(),
): Promise<string[]> {
  const { workDir } = space
  if (!workDir || !stillIdle()) return []
  const own = space.checkouts.map((c) => realOr(c.path))
  const removed: string[] = []
  for (const folder of new Set(space.checkouts.map((c) => c.folder))) {
    // The list git kept at the last sweep, while no worktree came, went or changed branch since.
    const signature = worktreesSignature(folder)
    const kept = sweep.memo.lists.get(folder)
    const listed = signature !== undefined && kept?.signature === signature ? kept.listed : await tryGit(run, folder, ['worktree', 'list', '--porcelain'])
    if (signature !== undefined) sweep.memo.lists.set(folder, { signature, listed })
    for (const entry of (listed ?? '').split('\n\n')) {
      const path = entry.match(/^worktree (.+)$/m)?.[1]
      const branch = entry.match(/^branch refs\/heads\/(.+)$/m)?.[1]
      if (!path || !branch || !existsSync(path)) continue
      if (own.includes(realOr(path)) || !within(realOr(path), realOr(workDir))) continue
      const merged = await remembered(sweep, `stray\n${path}\n${branch}`, folder, branch, undefined, async () => {
        if (!(await upstreamsOf(run, folder, sweep))?.branches.get(branch)?.gone) return {}
        const tip = await tipOf(run, folder, branch)
        if (!tip) return {}
        return (await tryGit(run, folder, ['for-each-ref', '--contains', tip, '--format=%(refname)', 'refs/remotes/'])) ? { reason: 'merged', tip } : {}
      })
      if (!merged.reason || !merged.tip) continue
      const files = await filesOf(run, path)
      if (!files || keepWhy(files)) continue
      if (!stillIdle()) return removed
      // Without --force, git itself refuses a worktree that changed since the status above.
      if ((await tryGit(run, folder, ['worktree', 'remove', path])) === undefined) continue
      await deleteBranchAt(run, folder, branch, merged.tip)
      removed.push(path)
    }
  }
  return removed
}

// A subagent's copy that took itself away, and why.
export type CopyRemoved = { path: string; worker: string; name: string; branch: string; reason: string; branchKept?: true; ignored?: string[] }

// Removes subagents' copies (Settings → Subagents' own copy) whose branch was merged outside Kothar, such as its pull
// request merged on GitHub: the core removes a copy when the user merges or discards it from the subagent's report,
// but not then. Only a copy that's done (waiting for review, or kept), has nothing uncommitted or untracked, and whose
// branch counts as merged (mergedReason); only while the space is still idle. Its branch goes with git branch -d, so
// git keeps one whose work isn't in the default branch (a squash merge) and says so. The core finds the copy gone and
// makes a fresh one if the subagent works again.
export async function cleanupSubagentCopies(
  run: Run,
  space: Pick<SpaceDetail, 'workerCheckouts'>,
  stillIdle: () => boolean = () => true,
  known?: KnownPr,
  sweep: Sweep = newSweep(),
): Promise<CopyRemoved[]> {
  const removed: CopyRemoved[] = []
  for (const copy of space.workerCheckouts ?? []) {
    if (copy.state === 'working' || copy.path === copy.folder || !existsSync(copy.path)) continue
    // The branch from the HEAD file, and whether it's merged before whether it's clean: most copies' branches were
    // never pushed, which the repo's one listing of upstreams tells, so a space with a hundred copies doesn't run three
    // for each.
    const fromFile = headBranchOf(copy.path)
    const branch = fromFile === undefined ? await tryGit(run, copy.path, ['symbolic-ref', '--quiet', '--short', 'HEAD']) : fromFile
    if (!branch) continue
    const { reason, tip } = await mergedAt(run, copy.path, branch, known, sweep)
    if (!reason || !tip) continue
    const files = await filesOf(run, copy.path)
    if (!files || keepWhy(files)) continue
    if (!stillIdle()) return removed
    // Without --force, git itself refuses a copy that changed since the status above.
    if ((await tryGit(run, copy.folder, ['worktree', 'remove', copy.path])) === undefined) continue
    const deleted = await deleteBranchAt(run, copy.folder, branch, tip, true)
    removed.push({ path: copy.path, worker: copy.worker, name: copy.name, branch, reason, ...(!deleted && { branchKept: true as const }), ...(files.ignored.length && { ignored: files.ignored }) })
  }
  return removed
}
