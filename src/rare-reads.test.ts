import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ExtensionHost } from '@kothar/extension-api'
import { sandboxingMachine } from '@kothar/core/test-machine'
import { repoState } from './index.ts'
import { gitDirsOf, mayChangeRefs, type RareCache } from './rare-reads.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function tempDir() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kothar-rare-')))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=T', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' })

function repo() {
  const dir = tempDir()
  sh(dir, 'init', '-q', '-b', 'main')
  writeFileSync(join(dir, 'a.txt'), 'one\n')
  sh(dir, 'add', '.')
  sh(dir, 'commit', '-q', '-m', 'first')
  return dir
}

// host.run on this computer, counting git's calls by their first argument after -C.
function counting() {
  const calls: string[][] = []
  const run: ExtensionHost['run'] = (command, args, options) => {
    if (command === 'git') calls.push(args.slice(2))
    return sandboxingMachine.run(command, args, { ...options, cwd: options?.cwd ?? process.cwd() })
  }
  return { run, calls }
}

const rareCalls = (calls: string[][]) =>
  calls.filter((a) => a[0] === 'remote' || a[0] === 'symbolic-ref' || (a[0] === 'rev-parse' && a.includes('--verify')) || a.includes('@{upstream}'))

describe('the reads that rarely change', () => {
  it('are read once, then kept while git’s files stay the same', async () => {
    const dir = repo()
    const { run, calls } = counting()
    const rare: RareCache = new Map()
    const first = await repoState(run, { folder: dir, path: dir }, undefined, { rare })
    expect(rareCalls(calls).length).toBeGreaterThanOrEqual(3)
    calls.length = 0
    writeFileSync(join(dir, 'a.txt'), 'one\ntwo\n')
    const second = await repoState(run, { folder: dir, path: dir }, undefined, { rare })
    expect(rareCalls(calls)).toEqual([])
    // What changes often is still read: the new line shows.
    expect(second.uncommitted).toEqual([{ path: 'a.txt', added: 1, removed: 0, seen: expect.any(String) }])
    expect(second.base).toBe(first.base)
    expect(second.remote).toBe(first.remote)
  })

  it('are read again once a remote is added, and not for a switched branch, whose upstream the status tells', async () => {
    const dir = repo()
    const { run, calls } = counting()
    const rare: RareCache = new Map()
    expect((await repoState(run, { folder: dir, path: dir }, undefined, { rare })).remote).toBeUndefined()
    const origin = tempDir()
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
    sh(dir, 'remote', 'add', 'origin', origin)
    sh(dir, 'push', '-q', '-u', 'origin', 'main')
    const pushed = await repoState(run, { folder: dir, path: dir }, undefined, { rare })
    expect(pushed.remote).toBe(true)
    expect(pushed.upstream).toBe('origin/main')
    sh(dir, 'switch', '-q', '-c', 'feature')
    calls.length = 0
    const feature = await repoState(run, { folder: dir, path: dir }, undefined, { rare })
    expect(feature.branch).toBe('feature')
    expect(feature.upstream).toBeUndefined()
    expect(rareCalls(calls)).toEqual([])
  })

  it('see an empty repo get its first commit', async () => {
    const dir = tempDir()
    sh(dir, 'init', '-q', '-b', 'main')
    const { run } = counting()
    const rare: RareCache = new Map()
    writeFileSync(join(dir, 'a.txt'), 'one\n')
    expect((await repoState(run, { folder: dir, path: dir }, undefined, { rare })).uncommitted).toEqual([{ path: 'a.txt', untracked: true, added: 1, removed: 0, seen: expect.any(String) }])
    sh(dir, 'add', '.')
    sh(dir, 'commit', '-q', '-m', 'first')
    writeFileSync(join(dir, 'a.txt'), 'one\ntwo\n')
    expect((await repoState(run, { folder: dir, path: dir }, undefined, { rare })).uncommitted).toEqual([{ path: 'a.txt', added: 1, removed: 0, seen: expect.any(String) }])
  })

  it('find a worktree’s own HEAD and the refs it shares', () => {
    const dir = repo()
    const tree = join(tempDir(), 'tree')
    sh(dir, 'worktree', 'add', '-q', '-b', 'side', tree)
    expect(gitDirsOf(dir)).toEqual({ own: join(dir, '.git'), common: join(dir, '.git') })
    expect(gitDirsOf(tree)).toEqual({ own: join(dir, '.git/worktrees/tree'), common: join(dir, '.git') })
    expect(gitDirsOf(tempDir())).toBeUndefined()
  })

  it('are read again after a git or gh command, and not after others', () => {
    for (const command of ['git commit -m x', 'cd repo && git push', 'gh pr create', 'npm test; git log']) expect(mayChangeRefs(command)).toBe(true)
    for (const command of ['rg thing', 'legit', 'digit 3', 'npm test', 'git-lfs-free']) expect(mayChangeRefs(command)).toBe(false)
  })
})
