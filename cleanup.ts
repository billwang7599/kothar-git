import { existsSync, realpathSync } from 'node:fs'
import type { Checkout, ExtensionHost, SpaceDetail } from '@kothar/extension-api'

// Removing a space's checkout once its work is merged, and other worktrees an agent made in the space's work folder.
// The checkout's folder is the user's own checkout and is never touched; a checkout with any uncommitted or untracked
// file stays. The core makes a fresh checkout at the space's next message. The core still removes a deleted space's
// checkouts itself, since it made them (design rule 10); only this optional cleanup of merged work lives here. The
// Machine is this computer for now, so the file system can tell what exists.

type Run = ExtensionHost['run']
const GIT_TIMEOUT_MS = 30_000
const FETCH_TIMEOUT_MS = 60_000
const GH_TIMEOUT_MS = 15_000

// branchKept: the checkout went but git wouldn't delete its branch (checked out elsewhere, say).
export type Cleanup =
  | { removed: true; branch: string; reason: string; branchKept?: true }
  | { removed: false; why: string }

async function git(run: Run, cwd: string, args: string[], timeoutMs = GIT_TIMEOUT_MS) {
  const result = await run('git', ['-C', cwd, ...args], { cwd, timeoutMs })
  if (result.code !== 0) throw new Error(result.stderr.trim() || `git ${args[0]} failed`)
  return result.stdout.trim()
}

const tryGit = (run: Run, cwd: string, args: string[], timeoutMs?: number) =>
  git(run, cwd, args, timeoutMs).then(
    (out) => out,
    () => undefined,
  )

const isAncestor = async (run: Run, cwd: string, commit: string, of: string) =>
  (await run('git', ['-C', cwd, 'merge-base', '--is-ancestor', commit, of], { cwd, timeoutMs: GIT_TIMEOUT_MS }))
    .code === 0

const within = (inner: string, outer: string) => inner.startsWith(outer.replace(/\/?$/, '/'))

async function mergedPr(run: Run, cwd: string, branch: string) {
  try {
    const result = await run('gh', ['pr', 'view', branch, '--json', 'number,state'], { cwd, timeoutMs: GH_TIMEOUT_MS })
    if (result.code !== 0) return undefined
    const pr = JSON.parse(result.stdout)
    return pr?.state === 'MERGED' && typeof pr.number === 'number' ? (pr.number as number) : undefined
  } catch {
    return undefined
  }
}

// Why the branch counts as merged, or undefined. gh's word on its pull request comes first, since a squash merge
// leaves the branch's commits off the default branch. Without one, git alone: the branch was pushed, its upstream
// has gone (deleted on merge) and its tip is on the remote's default branch. A branch never pushed doesn't count, so
// a fresh checkout that is still level with its base isn't taken for merged.
export async function mergedReason(run: Run, cwd: string, branch: string) {
  const pr = await mergedPr(run, cwd, branch)
  if (pr !== undefined) return `its pull request #${pr} was merged`
  await tryGit(run, cwd, ['fetch', '--prune', '--quiet'], FETCH_TIMEOUT_MS)
  const track = await tryGit(run, cwd, ['for-each-ref', '--format=%(upstream:track)', `refs/heads/${branch}`])
  if (track !== '[gone]') return undefined
  const base = await tryGit(run, cwd, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])
  if (!base || !(await isAncestor(run, cwd, branch, base))) return undefined
  return `it was merged into ${base}`
}

// stillIdle: asked again right before removing, since a message may have started the space meanwhile.
export async function cleanupCheckout(
  run: Run,
  checkout: Checkout,
  workDir: string | undefined,
  stillIdle: () => boolean = () => true,
): Promise<Cleanup> {
  const { folder, path } = checkout
  if (path === folder || !workDir || !within(path, workDir)) {
    return { removed: false, why: 'not a checkout of the space' }
  }
  // What the agent has checked out now, which may be a branch of its own rather than the one Kothar made.
  const branch = await tryGit(run, path, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  if (!branch) return { removed: false, why: 'no branch checked out' }
  const status = await tryGit(run, path, ['status', '--porcelain'])
  if (status === undefined) return { removed: false, why: 'git status failed' }
  if (status) return { removed: false, why: 'uncommitted changes' }
  const reason = await mergedReason(run, path, branch)
  if (!reason) return { removed: false, why: 'not merged' }
  // The branch Kothar made goes too when it holds nothing the merged branch doesn't.
  const made = checkout.branch !== branch && (await isAncestor(run, path, checkout.branch, branch))
  if (!stillIdle()) return { removed: false, why: 'in use by a running chat' }
  // Without --force, git itself refuses a worktree that changed since the status above. With the user's folder moved
  // or deleted, there's no repo to ask, and the checkout stays too.
  try {
    await git(run, folder, ['worktree', 'remove', path])
  } catch (error) {
    return { removed: false, why: `git kept it: ${error instanceof Error ? error.message : String(error)}` }
  }
  const deleted = (await tryGit(run, folder, ['branch', '-D', branch])) !== undefined
  if (made) await tryGit(run, folder, ['branch', '-D', checkout.branch])
  return { removed: true, branch, reason, ...(!deleted && { branchKept: true as const }) }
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
): Promise<string[]> {
  const { workDir } = space
  if (!workDir || !stillIdle()) return []
  const own = space.checkouts.map((c) => realOr(c.path))
  const removed: string[] = []
  for (const folder of new Set(space.checkouts.map((c) => c.folder))) {
    await tryGit(run, folder, ['fetch', '--prune', '--quiet'], FETCH_TIMEOUT_MS)
    const listed = await tryGit(run, folder, ['worktree', 'list', '--porcelain'])
    for (const entry of (listed ?? '').split('\n\n')) {
      const path = entry.match(/^worktree (.+)$/m)?.[1]
      const branch = entry.match(/^branch refs\/heads\/(.+)$/m)?.[1]
      if (!path || !branch || !existsSync(path)) continue
      if (own.includes(realOr(path)) || !within(realOr(path), realOr(workDir))) continue
      const ref = `refs/heads/${branch}`
      if ((await tryGit(run, folder, ['for-each-ref', '--format=%(upstream:track)', ref])) !== '[gone]') continue
      if (!(await tryGit(run, folder, ['for-each-ref', '--contains', ref, '--format=%(refname)', 'refs/remotes/']))) continue
      if ((await tryGit(run, path, ['status', '--porcelain'])) !== '') continue
      if (!stillIdle()) return removed
      // Without --force, git itself refuses a worktree that changed since the status above.
      if ((await tryGit(run, folder, ['worktree', 'remove', path])) === undefined) continue
      await tryGit(run, folder, ['branch', '-D', branch])
      removed.push(path)
    }
  }
  return removed
}

// A subagent's copy that took itself away, and why.
export type CopyRemoved = { path: string; worker: string; name: string; branch: string; reason: string; branchKept?: true }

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
): Promise<CopyRemoved[]> {
  const removed: CopyRemoved[] = []
  for (const copy of space.workerCheckouts ?? []) {
    if (copy.state === 'working' || copy.path === copy.folder || !existsSync(copy.path)) continue
    const branch = await tryGit(run, copy.path, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
    if (!branch) continue
    if ((await tryGit(run, copy.path, ['status', '--porcelain'])) !== '') continue
    const reason = await mergedReason(run, copy.path, branch)
    if (!reason) continue
    if (!stillIdle()) return removed
    // Without --force, git itself refuses a copy that changed since the status above.
    if ((await tryGit(run, copy.folder, ['worktree', 'remove', copy.path])) === undefined) continue
    const deleted = (await tryGit(run, copy.folder, ['branch', '-d', branch])) !== undefined
    removed.push({ path: copy.path, worker: copy.worker, name: copy.name, branch, reason, ...(!deleted && { branchKept: true as const }) })
  }
  return removed
}
