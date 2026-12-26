// "Remove merged worktrees" never deletes work: a commit made after the pull request merged keeps the worktree and its
// branch, a branch that moves between the check and its delete stays, and a .env keeps its worktree. Real git, a local
// bare origin, no network; the pull request is what the last Fetch would have kept.
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { ExtensionHost } from '@kothar/extension-api'
import { sandboxingMachine } from '@kothar/core/test-machine'
import { cleanupCheckout, cleanupStrayWorktrees, cleanupSubagentCopies, filesOf, type KnownPr } from './cleanup.ts'
import { sh, tempDir } from './review-kit.test-helper.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

let after: { when: (args: string[]) => boolean; then: () => void } | undefined
const run: ExtensionHost['run'] = async (command, args, opts) => {
  const result = await sandboxingMachine.run(command, args, { ...opts, cwd: opts?.cwd ?? process.cwd() })
  if (after?.when(args)) {
    const hook = after
    after = undefined
    hook.then()
  }
  return result
}
const commit = (dir: string, file: string, message: string) => {
  appendFileSync(join(dir, file), `${message}\n`)
  sh(dir, 'add', file)
  sh(dir, 'commit', '-q', '-m', message)
}
const tipOf = (dir: string, ref: string) => {
  try {
    return sh(dir, 'rev-parse', '--verify', '--quiet', ref).trim()
  } catch {
    return undefined
  }
}

// A repo pushed to a bare origin, a work folder, and a worktree on its own branch with one commit: the pull request's.
function setup(name = 'kothar/w1') {
  const root = tempDir(cleanups, 'cleanup-safety')
  const folder = join(root, 'repo')
  const origin = join(root, 'origin.git')
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
  execFileSync('git', ['init', '-q', '-b', 'main', folder])
  writeFileSync(join(folder, '.gitignore'), '.env\n.env.*\nbuild/\n')
  sh(folder, 'add', '.gitignore')
  commit(folder, 'a.txt', 'first')
  sh(folder, 'remote', 'add', 'origin', origin)
  sh(folder, 'push', '-q', '-u', 'origin', 'main')
  const workDir = join(root, 'work')
  mkdirSync(workDir)
  const path = join(workDir, 'wt1')
  sh(folder, 'worktree', 'add', '-q', '-b', name, path, 'main')
  commit(path, 'a.txt', 'pull request work')
  const prHead = tipOf(path, 'HEAD')!
  // What the last Fetch found: the pull request merged (squash), at the commit it had then.
  const known: KnownPr = () => ({ number: 7, state: 'MERGED', head: prHead })
  return { folder, path, workDir, known, prHead, branch: name }
}

it('keeps a worktree with a commit made after its pull request merged, and its branch', async () => {
  const { folder, path, workDir, known, branch } = setup()
  commit(path, 'a.txt', 'follow-up after the merge')
  const followUp = tipOf(path, 'HEAD')
  const result = await cleanupCheckout(run, { folder, path, branch, from: 'main' }, workDir, () => true, known)
  expect(result).toEqual({ removed: false, why: 'has commits since its pull request merged' })
  expect(existsSync(path)).toBe(true)
  expect(tipOf(folder, `refs/heads/${branch}`)).toBe(followUp)
})

it('keeps a subagent’s worktree with a commit made after its pull request merged', async () => {
  const { folder, path, known, branch } = setup()
  commit(path, 'a.txt', 'follow-up after the merge')
  const copy = { folder, path, branch, from: 'main', worker: 'w1', name: 'FIX', state: 'review' as const }
  expect(await cleanupSubagentCopies(run, { workerCheckouts: [copy] }, () => true, known)).toEqual([])
  expect(existsSync(path)).toBe(true)
})

it('takes a pull request kept before its commit was known as not known to be merged', async () => {
  const { folder, path, workDir, branch } = setup()
  const old: KnownPr = () => ({ number: 7, state: 'MERGED' })
  expect(await cleanupCheckout(run, { folder, path, branch, from: 'main' }, workDir, () => true, old)).toMatchObject({ removed: false })
  expect(existsSync(path)).toBe(true)
})

it('still removes a merged worktree whose tip is the pull request’s, and deletes its branch', async () => {
  const { folder, path, workDir, known, branch } = setup()
  writeFileSync(join(folder, 'unrelated'), '')
  const result = await cleanupCheckout(run, { folder, path, branch, from: 'main' }, workDir, () => true, known)
  expect(result).toEqual({ removed: true, branch, reason: 'its pull request #7 was merged' })
  expect(existsSync(path)).toBe(false)
  expect(tipOf(folder, `refs/heads/${branch}`)).toBeUndefined()
})

it('leaves the branch when it moves between the check and its delete', async () => {
  const { folder, path, workDir, known, branch, prHead } = setup()
  // Once the worktree is gone, something moves the branch on: another worktree's commit, an agent's git branch -f.
  after = {
    when: (args) => args.includes('worktree') && args.includes('remove'),
    then: () => {
      const moved = sh(folder, 'commit-tree', '-p', prHead, '-m', 'made after the check', `${prHead}^{tree}`).trim()
      sh(folder, 'update-ref', `refs/heads/${branch}`, moved)
    },
  }
  const result = await cleanupCheckout(run, { folder, path, branch, from: 'main' }, workDir, () => true, known)
  expect(result).toMatchObject({ removed: true, branchKept: true })
  const now = tipOf(folder, `refs/heads/${branch}`)
  expect(now).toBeDefined()
  expect(now).not.toBe(prHead)
})

it('leaves a stray worktree’s branch when it moves between the check and its delete', async () => {
  const { folder, workDir } = setup()
  const stray = join(workDir, 'stray')
  sh(folder, 'worktree', 'add', '-q', '-b', 'agent/x', stray, 'main')
  commit(stray, 'b.txt', 'stray work')
  sh(stray, 'push', '-q', '-u', 'origin', 'agent/x')
  sh(folder, 'push', '-q', 'origin', 'agent/x:main')
  sh(folder, 'fetch', '-q')
  sh(folder, 'push', '-q', 'origin', '--delete', 'agent/x')
  sh(folder, 'fetch', '-q', '--prune')
  const checked = tipOf(folder, 'refs/heads/agent/x')!
  after = {
    when: (args) => args.includes('worktree') && args.includes('remove'),
    then: () => sh(folder, 'update-ref', 'refs/heads/agent/x', sh(folder, 'commit-tree', '-p', checked, '-m', 'later', `${checked}^{tree}`).trim()),
  }
  const space = { workDir, checkouts: [{ folder, path: join(workDir, 'own'), branch: 'kothar/own', from: 'main' }] }
  expect(await cleanupStrayWorktrees(run, space)).toEqual([stray])
  expect(tipOf(folder, 'refs/heads/agent/x')).not.toBe(checked)
  expect(tipOf(folder, 'refs/heads/agent/x')).toBeDefined()
})

it('keeps a merged worktree holding a .env, and says why', async () => {
  const { folder, path, workDir, known, branch } = setup()
  writeFileSync(join(path, '.env.local'), 'SECRET=1\n')
  const result = await cleanupCheckout(run, { folder, path, branch, from: 'main' }, workDir, () => true, known)
  expect(result).toEqual({ removed: false, why: 'has a .env file' })
  expect(existsSync(join(path, '.env.local'))).toBe(true)
  const copy = { folder, path, branch, from: 'main', worker: 'w1', name: 'FIX', state: 'review' as const }
  expect(await cleanupSubagentCopies(run, { workerCheckouts: [copy] }, () => true, known)).toEqual([])
  expect(existsSync(join(path, '.env.local'))).toBe(true)
})

it.each([
  ['the only file in its folder', 'server/config'],
  ['in a folder that is ignored itself', 'build'],
])('keeps a merged worktree whose .env is %s', async (_, dir) => {
  const { folder, path, workDir, known, branch } = setup()
  mkdirSync(join(path, dir), { recursive: true })
  writeFileSync(join(path, dir, '.env'), 'SECRET=1\n')
  const result = await cleanupCheckout(run, { folder, path, branch, from: 'main' }, workDir, () => true, known)
  expect(result).toEqual({ removed: false, why: 'has a .env file' })
  expect(existsSync(join(path, dir, '.env'))).toBe(true)
})

it('says which ignored files went with a removed worktree', async () => {
  const { folder, path, workDir, known, branch } = setup()
  mkdirSync(join(path, 'build'))
  writeFileSync(join(path, 'build', 'out.js'), 'x\n')
  const result = await cleanupCheckout(run, { folder, path, branch, from: 'main' }, workDir, () => true, known)
  expect(result).toEqual({ removed: true, branch, reason: 'its pull request #7 was merged', ignored: ['build/'] })
})

it("looks at a worktree's files without rewriting git's index, which would make a commit of the agent's fail meanwhile", async () => {
  const dir = tempDir(cleanups, 'locks')
  sh(dir, 'init', '-q', '-b', 'main')
  writeFileSync(join(dir, 'a.txt'), 'one\n')
  sh(dir, 'add', '.')
  sh(dir, 'commit', '-q', '-m', 'first')
  // The file's time moved, its words the same: a plain git status takes the lock to note it in the index.
  utimesSync(join(dir, 'a.txt'), 1_000_000, 1_000_000)
  const index = () => statSync(join(dir, '.git/index')).mtimeMs
  const before = index()
  const run: ExtensionHost['run'] = (command, args, options) => sandboxingMachine.run(command, args, { ...options, cwd: options?.cwd ?? dir })
  expect(await filesOf(run, dir)).toMatchObject({ changed: false })
  expect(index()).toBe(before)
  sh(dir, 'status', '--porcelain')
  expect(index()).not.toBe(before)
})
