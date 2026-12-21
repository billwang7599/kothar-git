import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ExtensionHost } from '@kothar/extension-api'
import { sandboxingMachine } from '@kothar/core/test-machine'
import { makeStackRepo } from './fixtures/stack-repo.ts'
import { branchStatus } from './branch-review.ts'
import { groupStatus, standsText, unpushed } from './stack-view.ts'
import { buildStacks, cachedStacks, parseFirstParents, parseRefs, parseWorktrees, readStacks, type StackCache } from './stacks.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function tempDir() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kothar-stacks-')))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=T', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' })

// host.run on this computer, counting git's calls.
function counting() {
  const calls: string[][] = []
  const run: ExtensionHost['run'] = (command, args, options) => {
    if (command === 'git') calls.push(args.slice(2))
    return sandboxingMachine.run(command, args, { ...options, cwd: options?.cwd ?? process.cwd() })
  }
  return { run, calls }
}

describe('parsing git output', () => {
  it('reads refs, worktrees and first parents', () => {
    const refs = parseRefs('refs/heads/a\u0000abc\u0000100\u0000origin/a\u0000[ahead 2, behind 1]\u0000\u0000Do a: thing\n')
    expect(refs).toEqual([{ ref: 'refs/heads/a', sha: 'abc', date: 100, upstream: 'origin/a', track: '[ahead 2, behind 1]', symref: '', subject: 'Do a: thing' }])
    const worktrees = parseWorktrees('worktree /r\nHEAD 1\nbranch refs/heads/main\n\nworktree /w/x\nHEAD 2\nbranch refs/heads/ux/x\n\nworktree /w/d\nHEAD 3\ndetached\n')
    expect([...worktrees]).toEqual([
      ['main', '/r'],
      ['ux/x', '/w/x'],
    ])
    expect([...parseFirstParents('c b\nb a\na\n')]).toEqual([
      ['c', 'b'],
      ['b', 'a'],
      ['a', undefined],
    ])
  })
})

describe('building stacks', () => {
  const ref = (ref: string, sha: string, date: number, extra: Partial<ReturnType<typeof parseRefs>[number]> = {}) => ({
    ref,
    sha,
    date,
    upstream: '',
    track: '',
    symref: '',
    subject: `${ref} subject`,
    ...extra,
  })

  it('links branches that build on each other, forks newest on top, and sorts the rest', () => {
    // main: m. a on m; b on a; c on b (2 commits); f forks off a (newer than c); s alone on m; l local-only; d merged.
    const refs = [
      ref('refs/heads/main', 'm', 1),
      ref('refs/remotes/origin/main', 'm', 1),
      ref('refs/remotes/origin/HEAD', 'm', 1, { symref: 'refs/remotes/origin/main' }),
      ref('refs/heads/a', 'a', 2),
      ref('refs/remotes/origin/a', 'a', 2),
      ref('refs/heads/b', 'b', 3),
      ref('refs/remotes/origin/c', 'c2', 5),
      ref('refs/heads/f', 'f', 9),
      ref('refs/heads/s', 's', 4),
      ref('refs/remotes/origin/s', 's', 4),
      ref('refs/heads/l', 'l', 6),
      ref('refs/heads/d', 'old', 0),
    ]
    const firstParents = parseFirstParents(['a m', 'b a', 'c1 b', 'c2 c1', 'f a', 's m', 'l m'].join('\n'))
    const built = buildStacks({ refs, worktrees: new Map([['b', '/w/b']]), firstParents, here: 'b' })
    expect(built.base).toBe('origin/main')
    expect(built.baseName).toBe('main')
    expect(built.stacks).toHaveLength(1)
    const [stack] = built.stacks
    expect(stack!.branches.map((b) => b.name)).toEqual(['f', 'c', 'b', 'a'])
    expect(stack!.newest).toBe(9)
    const by = built.byName
    expect(by.get('c')).toMatchObject({ parent: 'b', adds: 2, local: false, pushed: true })
    expect(by.get('b')).toMatchObject({ parent: 'a', adds: 1, here: true, worktree: '/w/b', pushed: false })
    expect(by.get('a')!.parent).toBeUndefined()
    expect(built.singles.map((b) => b.name)).toEqual(['s'])
    expect(built.localOnly.map((b) => b.name)).toEqual(['l'])
    expect(built.merged.map((b) => b.name)).toEqual(['d'])
    expect(by.has('main')).toBe(false)
  })

  it('puts branches on one commit in a line by name rather than a tie', () => {
    const refs = [ref('refs/heads/main', 'm', 1), ref('refs/heads/x', 'a', 2), ref('refs/heads/y', 'a', 2)]
    const built = buildStacks({ refs, worktrees: new Map(), firstParents: parseFirstParents('a m') })
    expect(built.stacks[0]!.branches.map((b) => b.name)).toEqual(['y', 'x'])
    expect(built.byName.get('y')!.parent).toBe('x')
  })

  it('says nothing about pushing in a repo without origin, where nothing could be pushed', () => {
    const refs = [ref('refs/heads/main', 'm', 1), ref('refs/heads/x', 'x', 2), ref('refs/heads/y', 'y', 3)]
    const built = buildStacks({ refs, worktrees: new Map(), firstParents: parseFirstParents('x m\ny x') })
    const [y, x] = built.stacks[0]!.branches
    expect(built.localOnly).toEqual([])
    expect([y!.noRemote, unpushed(y!), unpushed(x!)]).toEqual([true, false, false])
    expect(branchStatus(y!, {}).text).toBe('Ready')
    expect(groupStatus({ kind: 'stack', ...built.stacks[0]! })).toBe('2 branches')
    expect(standsText(y!, built)).toBe('1 commit ahead of x')
    // A lone branch stands with the others, not on an "Only on this Mac" card that says it was never pushed.
    const lone = buildStacks({ refs: [ref('refs/heads/main', 'm', 1), ref('refs/heads/l', 'l', 2)], worktrees: new Map(), firstParents: parseFirstParents('l m') })
    expect([lone.singles.map((b) => b.name), lone.localOnly]).toEqual([['l'], []])
    // With origin, a branch it hasn't got still says so.
    const pushedRefs = [...refs, ref('refs/remotes/origin/main', 'm', 1)]
    const withOrigin = buildStacks({ refs: pushedRefs, worktrees: new Map(), firstParents: parseFirstParents('x m\ny x') })
    expect(branchStatus(withOrigin.byName.get('y')!, {}).text).toBe('Not pushed')
  })

  it('reads ahead, behind and gone from the upstream', () => {
    const refs = [
      ref('refs/heads/main', 'm', 1),
      ref('refs/heads/a', 'a', 2, { upstream: 'origin/a', track: '[ahead 2, behind 1]' }),
      ref('refs/heads/g', 'g', 3, { upstream: 'origin/g', track: '[gone]' }),
    ]
    const built = buildStacks({ refs, worktrees: new Map(), firstParents: parseFirstParents('a m\ng m') })
    expect(built.byName.get('a')).toMatchObject({ ahead: 2, behind: 1 })
    expect(built.byName.get('g')).toMatchObject({ gone: true })
  })
})

describe('reading a repo', () => {
  it('finds a stack, single, local-only and merged branches in a real repo', async () => {
    const dir = makeStackRepo(tempDir(), { stack: 3, singles: 2, localOnly: 1, merged: 2, checkout: 'ux/stack-2' })
    const { run } = counting()
    const read = await readStacks(run, dir)
    expect(read.base).toBe('origin/main')
    expect(read.stacks.map((s) => s.branches.map((b) => b.name))).toEqual([['ux/stack-3', 'ux/stack-2', 'ux/stack-1']])
    expect(read.byName.get('ux/stack-2')).toMatchObject({ here: true, parent: 'ux/stack-1', adds: 1, subject: 'Stack step 2: change part 2' })
    expect(read.singles.map((b) => b.name)).toEqual(['ux/single-2', 'ux/single-1'])
    expect(read.localOnly.map((b) => b.name)).toEqual(['wip/local-1'])
    expect(read.merged.map((b) => b.name).sort()).toEqual(['done/merged-1', 'done/merged-2'])
  })

  it('shows a branch checked out in another worktree', async () => {
    const dir = makeStackRepo(tempDir(), { stack: 2 })
    const other = join(tempDir(), 'copy')
    sh(dir, 'worktree', 'add', '-q', other, 'ux/stack-1')
    const read = await readStacks(counting().run, dir)
    expect(realpathSync(read.byName.get('ux/stack-1')!.worktree!)).toBe(realpathSync(other))
    expect(read.byName.get('ux/stack-1')!.here).toBeUndefined()
  })

  it('works in a repo with no branches but main and no origin', async () => {
    const dir = tempDir()
    sh(dir, 'init', '-q', '-b', 'main')
    sh(dir, 'commit', '-q', '--allow-empty', '-m', 'first')
    const read = await readStacks(counting().run, dir)
    expect(read).toMatchObject({ base: 'main', stacks: [], singles: [], localOnly: [], merged: [] })
  })

  it('reads 137 stacked branches in at most three git calls, and keeps them until a ref moves', async () => {
    const dir = makeStackRepo(tempDir(), { stack: 137, singles: 3, localOnly: 2, merged: 4 })
    const { run, calls } = counting()
    const cache: StackCache = new Map()
    const started = performance.now()
    const read = await cachedStacks(run, dir, cache)
    const took = performance.now() - started
    expect(calls.length).toBeLessThanOrEqual(3)
    expect(read.stacks[0]!.branches).toHaveLength(137)
    expect(read.stacks[0]!.branches[0]!.name).toBe('ux/stack-137')
    // Generous for a loaded CI box; on a Mac it's a few ms beyond git's own time.
    expect(took).toBeLessThan(2000)
    calls.length = 0
    const again = await cachedStacks(run, dir, cache)
    expect(again).toBe(read)
    expect(calls).toEqual([])
    sh(dir, 'branch', 'ux/new-one', 'main')
    const moved = await cachedStacks(run, dir, cache)
    expect(calls.length).toBeGreaterThan(0)
    expect(moved.byName.get('ux/new-one')).toMatchObject({ merged: true })
  })
})
