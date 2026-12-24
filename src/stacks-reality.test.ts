// Stacks as they really are: a lower branch amended under the one above, squash- and rebase-merged branches, branches
// deleted on origin, backups and finished subagent branches, branches on one commit, a default branch not called
// main, and a declared planned order. Each built with real git.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ExtensionHost, ExtensionListItem, ExtensionStorage, ExtensionView } from '@kothar/extension-api'
import { sandboxingMachine } from '@kothar/core/test-machine'
import { belowOf, createBranchReads } from './branch-reads.ts'
import { makeStackRepo } from './fixtures/stack-repo.ts'
import { declareParent, loadOrder, ORDER_FILE } from './stack-order.ts'
import { parseMergeTrees } from './squash-check.ts'
import { guessBaseName, readStacks, settledStacks } from './stacks.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function tempDir() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kothar-stacks-real-')))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const run: ExtensionHost['run'] = (command, args, options) => sandboxingMachine.run(command, args, { ...options, cwd: options?.cwd ?? process.cwd() })

// git at a given time (seconds), so commits and reflog lines are ordered as written.
let clock = 1_700_000_000
const sh = (cwd: string, ...args: string[]) => {
  clock += 10
  const date = `${clock} +0000`
  return execFileSync('git', ['-C', cwd, '-c', 'user.name=T', '-c', 'user.email=t@t', ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  })
}

function repo(base = 'main') {
  const dir = tempDir()
  sh(dir, 'init', '-q', '-b', base)
  writeFileSync(join(dir, 'README.md'), 'hello\n')
  sh(dir, 'add', '.')
  sh(dir, 'commit', '-q', '-m', 'First')
  return dir
}

// A commit adding one file on the branch checked out.
const commit = (dir: string, file: string, text = `${file}\n`, message = `Add ${file}`) => {
  writeFileSync(join(dir, file), text)
  sh(dir, 'add', file)
  sh(dir, 'commit', '-q', '-m', message)
}

const names = (bs: { name: string }[]) => bs.map((b) => b.name)

describe('a lower branch amended under the one above', () => {
  it('keeps the stack whole: the branch above sits on the older version, counts only its own work and needs restack', async () => {
    const dir = repo()
    sh(dir, 'switch', '-q', '-c', 'a')
    commit(dir, 'a.txt')
    sh(dir, 'switch', '-q', '-c', 'b')
    commit(dir, 'b.txt')
    sh(dir, 'switch', '-q', '-c', 'c')
    commit(dir, 'c.txt')
    sh(dir, 'switch', '-q', 'a')
    const oldA = sh(dir, 'rev-parse', 'HEAD').trim()
    writeFileSync(join(dir, 'a.txt'), 'a, amended\n')
    sh(dir, 'commit', '-q', '-a', '--amend', '-m', 'Add a.txt, better')
    const stacks = await readStacks(run, dir)
    expect(stacks.stacks.map((s) => names(s.branches))).toEqual([['c', 'b', 'a']])
    const b = stacks.byName.get('b')!
    expect(b).toMatchObject({ parent: 'a', from: oldA, restack: 'behind', adds: 1 })
    expect(stacks.byName.get('c')).toMatchObject({ parent: 'b', adds: 1 })
    expect(stacks.byName.get('c')!.restack).toBeUndefined()
    // Its review is its own work only, not a's old commit.
    const reads = await createBranchReads().reads(run, dir, belowOf(stacks, b), b.tip)
    expect(reads.commits.map((c) => c.subject)).toEqual(['Add b.txt'])
    expect(reads.files.map((f) => f.path)).toEqual(['b.txt'])
  })

  it('reads a branch whose parent only moved on (new commits) as behind it, not as work of its own', async () => {
    const dir = repo()
    sh(dir, 'switch', '-q', '-c', 'a')
    commit(dir, 'a1.txt')
    sh(dir, 'switch', '-q', '-c', 'b')
    commit(dir, 'b.txt')
    sh(dir, 'switch', '-q', 'a')
    commit(dir, 'a2.txt')
    const stacks = await readStacks(run, dir)
    expect(stacks.byName.get('b')).toMatchObject({ parent: 'a', restack: 'behind', adds: 1 })
    expect(stacks.stacks.map((s) => names(s.branches))).toEqual([['b', 'a']])
  })
})

describe('work already in the default branch', () => {
  it('drops squash-merged and rebase-merged branches out of the stacks; the branch above goes on main and counts only its own work', async () => {
    const dir = repo()
    sh(dir, 'switch', '-q', '-c', 'a')
    commit(dir, 'a1.txt')
    commit(dir, 'a2.txt')
    sh(dir, 'switch', '-q', '-c', 'b')
    commit(dir, 'b.txt')
    sh(dir, 'switch', '-q', '-c', 'r', 'main')
    commit(dir, 'r1.txt')
    commit(dir, 'r2.txt')
    sh(dir, 'switch', '-q', '-c', 'keep', 'main')
    commit(dir, 'keep.txt')
    sh(dir, 'switch', '-q', 'main')
    sh(dir, 'merge', '-q', '--squash', 'a')
    sh(dir, 'commit', '-q', '-m', 'Add a (#1)')
    commit(dir, 'later.txt')
    sh(dir, 'cherry-pick', 'main..r')
    commit(dir, 'README.md', 'hello again\n', 'Edit the readme')
    // Before the checks: a and r stand, waiting on a content check (no network).
    const first = await readStacks(run, dir)
    expect(first.pending.map((p) => p.tip)).toEqual(expect.arrayContaining([first.byName.get('a')!.tip, first.byName.get('r')!.tip]))
    const stacks = await settledStacks(run, dir)
    expect(stacks.pending).toEqual([])
    expect(names(stacks.merged).sort()).toEqual(['a', 'r'])
    expect(stacks.byName.get('a')).toMatchObject({ merged: true, squashed: true })
    expect(stacks.stacks).toEqual([])
    expect(names(stacks.singles).sort()).toEqual(['b', 'keep'])
    const b = stacks.byName.get('b')!
    expect(b).toMatchObject({ parent: 'a', restack: 'parent-done' })
    const reads = await createBranchReads().reads(run, dir, belowOf(stacks, b), b.tip)
    expect(reads.commits.map((c) => c.subject)).toEqual(['Add b.txt'])
    expect(stacks.byName.get('keep')!.merged).toBe(false)
  })

  it('reads merge-tree’s answers for a batch', () => {
    expect(parseMergeTrees('1\0t1\0\x000\0t2\0f.txt\0\x001\0t3\0\0')).toEqual([
      { clean: true, tree: 't1' },
      { clean: false, tree: 't2' },
      { clean: true, tree: 't3' },
    ])
  })
})

describe('branches deleted on origin, backups and finished subagent branches', () => {
  it('sets them aside: out of the stacks, each kind on one quiet card', async () => {
    const remote = tempDir()
    sh(remote, 'init', '-q', '--bare', '-b', 'main')
    const dir = repo()
    sh(dir, 'remote', 'add', 'origin', remote)
    sh(dir, 'push', '-q', '-u', 'origin', 'main')
    sh(dir, 'remote', 'set-head', 'origin', 'main')
    // g was pushed, then deleted on origin; h sits on it.
    sh(dir, 'switch', '-q', '-c', 'g')
    commit(dir, 'g.txt')
    sh(dir, 'push', '-q', '-u', 'origin', 'g')
    sh(dir, 'switch', '-q', '-c', 'h')
    commit(dir, 'h.txt')
    sh(dir, 'push', '-q', '-u', 'origin', 'h')
    sh(dir, 'push', '-q', 'origin', '--delete', 'g')
    sh(dir, 'fetch', '-q', '--prune')
    // f is built on a subagent's branch; a backup of f's first commit; a subagent with work of its own.
    sh(dir, 'switch', '-q', '-c', 'kothar-subagent/kothar/1111-done', 'main')
    commit(dir, 'sub.txt')
    sh(dir, 'switch', '-q', '-c', 'f')
    commit(dir, 'f.txt')
    sh(dir, 'push', '-q', '-u', 'origin', 'f')
    sh(dir, 'branch', 'backup/f-pre-rebase', 'f')
    sh(dir, 'branch', 'f-backup', 'f')
    sh(dir, 'switch', '-q', '-c', 'kothar-subagent/kothar/2222-open', 'main')
    commit(dir, 'open.txt')
    sh(dir, 'switch', '-q', 'main')
    const stacks = await readStacks(run, dir)
    expect(names(stacks.gone)).toEqual(['g'])
    expect(stacks.byName.get('h')).toMatchObject({ parent: 'g', restack: 'parent-done' })
    expect(names(stacks.hidden).sort()).toEqual(['backup/f-pre-rebase', 'f-backup', 'kothar-subagent/kothar/1111-done'])
    expect(stacks.byName.get('kothar-subagent/kothar/1111-done')!.hidden).toBe('subagent')
    // f counts the subagent's work as its own; nothing stacks on a hidden branch.
    expect(stacks.byName.get('f')).toMatchObject({ adds: 2 })
    expect(stacks.byName.get('f')!.parent).toBeUndefined()
    expect(stacks.stacks).toEqual([])
    expect(names(stacks.singles).sort()).toEqual(['f', 'h'])
    expect(names(stacks.localOnly)).toEqual(['kothar-subagent/kothar/2222-open'])
  })

  it('brings a 160-branch repo full of backups and finished subagent branches down to the real stack', async () => {
    const dir = makeStackRepo(tempDir(), { stack: 40 })
    // For each stacked branch a subagent's branch on the same commit, and every fourth a backup.
    for (let i = 1; i <= 40; i++) {
      sh(dir, 'branch', `kothar-subagent/kothar/${String(i).padStart(4, '0')}-step`, `ux/stack-${i}`)
      if (i % 4 === 0) sh(dir, 'branch', `backup/stack-${i}`, `ux/stack-${i}`)
    }
    const stacks = await readStacks(run, dir)
    expect(stacks.stacks.map((s) => s.branches.length)).toEqual([40])
    expect(stacks.hidden).toHaveLength(50)
  })
})

describe('branches on one commit', () => {
  it('stand in the order they were made, not by name', async () => {
    const dir = repo()
    sh(dir, 'switch', '-q', '-c', 'c')
    commit(dir, 'c.txt')
    sh(dir, 'branch', 'zz', 'c')
    sh(dir, 'branch', 'aa-top', 'c')
    const stacks = await readStacks(run, dir)
    expect(stacks.stacks.map((s) => names(s.branches))).toEqual([['aa-top', 'zz', 'c']])
  })
})

describe('a default branch not called main', () => {
  it('is guessed from the git folder’s files, loose or packed, so the log starts at once', () => {
    const dir = repo('master')
    expect(guessBaseName(dir)).toBe('master')
    sh(dir, 'pack-refs', '--all')
    expect(guessBaseName(dir)).toBe('master')
    sh(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk')
    expect(guessBaseName(dir)).toBe('trunk')
  })

})

// Storage as the extension's own folder has it, in memory.
function memoryStorage(): ExtensionStorage & { files: Map<string, string> } {
  const files = new Map<string, string>()
  return {
    files,
    dir: '/nowhere',
    read: (name) => files.get(name),
    write: (name, text) => void files.set(name, text),
    append: (name, text) => void files.set(name, (files.get(name) ?? '') + text),
    remove: (name) => void files.delete(name),
    list: () => [...files].map(([name, text]) => ({ name, size: text.length })),
  }
}

describe('a declared planned order', () => {
  it('shows local branches as the stack they’ll be, before they’re on each other', async () => {
    const dir = repo()
    sh(dir, 'switch', '-q', '-c', 'x')
    commit(dir, 'x.txt')
    sh(dir, 'switch', '-q', '-c', 'y', 'main')
    commit(dir, 'y.txt')
    sh(dir, 'switch', '-q', 'main')
    const plain = await readStacks(run, dir)
    expect(plain.stacks).toEqual([])
    const storage = memoryStorage()
    declareParent(storage, dir, 'y', 'x')
    expect(JSON.parse(storage.files.get(ORDER_FILE)!)).toEqual({ [dir]: { y: 'x' } })
    const stacks = await readStacks(run, dir, loadOrder(storage, dir))
    expect(stacks.stacks.map((s) => names(s.branches))).toEqual([['y', 'x']])
    const y = stacks.byName.get('y')!
    expect(y).toMatchObject({ parent: 'x', restack: 'planned', declared: true })
    // Its review is still only its own work.
    const reads = await createBranchReads().reads(run, dir, belowOf(stacks, y), y.tip)
    expect(reads.commits.map((c) => c.subject)).toEqual(['Add y.txt'])
    // Going back to git's order forgets it, and the file with it.
    declareParent(storage, dir, 'y', undefined)
    expect(storage.files.has(ORDER_FILE)).toBe(false)
  })

  it('decides the order of branches on one commit, and is ignored where it would loop', async () => {
    const dir = repo()
    sh(dir, 'switch', '-q', '-c', 'p')
    commit(dir, 'p.txt')
    sh(dir, 'branch', 'q', 'p')
    // Made later, q would be on top; declared, p goes on q.
    const stacks = await readStacks(run, dir, { p: 'q' })
    expect(stacks.stacks.map((s) => names(s.branches))).toEqual([['p', 'q']])
    expect(stacks.byName.get('p')!.declared).toBe(true)
    const looped = await readStacks(run, dir, { p: 'q', q: 'p' })
    expect(looped.stacks[0]!.branches).toHaveLength(2)
  })
})
