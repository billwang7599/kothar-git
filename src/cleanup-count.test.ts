// How many git processes the cleanup of merged worktrees starts after turns, and that it still removes what's merged.
import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { ChatDetail, ExtensionContext, ExtensionHost, SpaceDetail, WorkerCheckoutDetail } from '@kothar/extension-api'
import { createGitExtension, PANEL } from './index.ts'

const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=T', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' })

// With Remove merged worktrees on, a sweep follows every turn of the lead or a subagent once the space is idle. It used
// to ask git about each worktree's upstream twice (its copy, then the work folder's other worktrees), about 500
// processes a tool call in a space of 130 worktrees.
describe('Remove merged worktrees in a space with many worktrees', { timeout: 60_000 }, () => {
  const COPIES = 20
  // A fresh repo with an origin, the space's checkout, COPIES finished subagent copies in its work folder (every other
  // one pushed with an upstream, the rest never pushed), and a worktree an agent made there itself.
  function sweptSpace() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'kothar-git-sweep-')))
    cleanupDirs.push(root)
    const origin = join(root, 'origin.git')
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
    const repo = join(root, 'repo')
    mkdirSync(repo)
    sh(repo, 'init', '-q', '-b', 'main')
    writeFileSync(join(repo, 'a.txt'), 'one\n')
    sh(repo, 'add', '.')
    sh(repo, 'commit', '-q', '-m', 'first')
    sh(repo, 'remote', 'add', 'origin', origin)
    sh(repo, 'push', '-q', '-u', 'origin', 'main')
    sh(repo, 'remote', 'set-head', 'origin', 'main')
    const workDir = join(root, 'work')
    const own = join(workDir, 'repo')
    sh(repo, 'worktree', 'add', '-q', '-b', 'kothar/lead', own, 'main')
    const branchAt = (path: string, branch: string, push: boolean) => {
      sh(repo, 'worktree', 'add', '-q', '-b', branch, path, 'main')
      writeFileSync(join(path, `${branch.replace(/\//g, '-')}.txt`), 'work\n')
      sh(path, 'add', '-A')
      sh(path, 'commit', '-q', '-m', branch)
      if (push) sh(path, 'push', '-q', '-u', 'origin', branch)
      return path
    }
    const copies: WorkerCheckoutDetail[] = []
    for (let i = 0; i < COPIES; i++) {
      const path = branchAt(join(workDir, 'workers', `c${i}`, 'repo'), `sub/c${i}`, i % 2 === 0)
      copies.push({ folder: repo, path, branch: `sub/c${i}`, from: 'kothar/lead', worker: `c${i}`, name: `Copy ${i}`, state: i < 5 ? 'review' : 'kept' })
    }
    const stray = branchAt(join(workDir, 'stray'), 'agent/stray', true)
    // Merged as GitHub does on merging its pull request: into main on the remote, its branch deleted there.
    const mergeOnRemote = (branch: string) => {
      sh(repo, 'merge', '-q', '--no-ff', '-m', `Merge ${branch}`, branch)
      sh(repo, 'push', '-q', 'origin', 'main')
      execFileSync('git', ['-C', origin, 'update-ref', '-d', `refs/heads/${branch}`])
      sh(repo, 'fetch', '-q', '--prune')
    }

    const extension = createGitExtension({ now: () => 1_000_000 })
    let mergedPrs: { number: number; branch: string; head: string }[] = []
    // Runs once, right after the next listing of upstreams, before the sweep looks at any file again.
    let afterList: (() => void) | undefined
    const calls: string[][] = []
    const run: ExtensionHost['run'] = (command, args, options) => {
      calls.push([command, ...args])
      if (command === 'gh') {
        // GitHub, faked: the pull requests merged so far, as one list of every state.
        const prs = args.includes('all') ? mergedPrs.map((p) => ({ number: p.number, title: p.branch, state: 'MERGED', url: `u${p.number}`, headRefName: p.branch, headRefOid: p.head, isCrossRepository: false })) : []
        return Promise.resolve({ code: 0, stdout: JSON.stringify(prs), stderr: '' })
      }
      return new Promise((resolve) => {
        execFile(command, args, { cwd: options?.cwd, encoding: 'utf8', maxBuffer: 1 << 26 }, (error, stdout, stderr) => {
          if (args.includes('--format=%(refname)%00%(upstream)') && afterList) {
            afterList()
            afterList = undefined
          }
          resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr })
        })
      })
    }
    const at = new Date().toISOString()
    const chatOf = (id: string, extra: Partial<ChatDetail> = {}) => ({ id, title: id, status: 'idle', archived: false, keepsContext: true, folders: [repo], files: [], createdAt: at, ...extra }) as ChatDetail
    const leadChat = chatOf('space')
    const subChat = chatOf('c0', { parentId: 'space', worker: true })
    const chats = [leadChat, subChat]
    const detail: SpaceDetail = { id: 'space', name: 'Space', workDir, folders: [{ path: repo, git: true }], checkouts: [{ folder: repo, path: own, branch: 'kothar/lead', from: 'main' }], workerCheckouts: copies }
    const notes: string[] = []
    const store = new Map<string, string>()
    const storage = { dir: root, read: (f: string) => store.get(f), write: (f: string, text: string) => void store.set(f, text), append: () => {}, remove: () => {}, list: () => [] }
    const host = {
      run,
      space: () => ({ ...detail, workerCheckouts: copies.filter((c) => existsSync(c.path)) }),
      chats: () => chats,
      chat: (id: string) => chats.find((c) => c.id === id),
      refresh: () => {},
      spaceValues: () => ({ cleanup: true }),
      chatStorage: () => storage,
      storage,
      now: () => new Date(1_000_000),
      note: (_id: string, text: string) => void notes.push(text),
      error: () => {},
    } as unknown as ExtensionHost
    const context = { host, values: { cleanup: true } } as unknown as ExtensionContext
    // A subagent's turn, then the lead's: what one tool call of a subagent means.
    const turns = async () => {
      calls.splice(0)
      await extension.onTurnCompleted!({ chat: subChat } as never, context)
      await extension.onTurnCompleted!({ chat: leadChat } as never, context)
      return calls.filter((c) => c[0] === 'git')
    }
    const fetch = async () => {
      const tab = extension.panels!.find((p) => p.id === PANEL)!
      await tab.onAction!({ name: 'fetch' }, leadChat, context)
    }
    const mergePr = (branch: string, number: number) => void (mergedPrs = [...mergedPrs, { number, branch, head: sh(repo, 'rev-parse', branch).trim() }])
    const whileListing = (change: () => void) => void (afterList = change)
    return { repo, origin, copies, stray, notes, turns, fetch, mergeOnRemote, mergePr, branchAt, whileListing }
  }
  const cleanupDirs: string[] = []
  afterAll(() => {
    for (const d of cleanupDirs) rmSync(d, { recursive: true, force: true })
  })

  it("reads each repo's upstreams once a sweep, not once a worktree", async () => {
    const t = sweptSpace()
    const git = await t.turns()
    expect(git.filter((c) => c.includes('for-each-ref'))).toHaveLength(2)
    expect(git.length).toBeLessThanOrEqual(6)
    expect(t.notes).toEqual([])
    for (const c of t.copies) expect(existsSync(c.path)).toBe(true)
    expect(existsSync(t.stray)).toBe(true)
  })

  it('a sweep with nothing new since the last starts no git at all', async () => {
    const t = sweptSpace()
    await t.turns()
    expect(await t.turns()).toEqual([])
    expect(await t.turns()).toEqual([])
  })

  it('a commit in one worktree has the next sweep ask only about the repo, not every worktree', async () => {
    const t = sweptSpace()
    await t.turns()
    const one = t.copies[3]!.path
    writeFileSync(join(one, 'more.txt'), 'more\n')
    sh(one, 'add', '-A')
    sh(one, 'commit', '-q', '-m', 'more')
    const git = await t.turns()
    expect(git.length).toBeLessThanOrEqual(2)
    expect(await t.turns()).toEqual([])
  })

  it('still removes a copy and a worktree whose branch is merged later', async () => {
    const t = sweptSpace()
    await t.turns()
    await t.turns()
    t.mergeOnRemote('sub/c4')
    t.mergeOnRemote('agent/stray')
    await t.turns()
    expect(existsSync(t.copies[4]!.path)).toBe(false)
    expect(existsSync(t.stray)).toBe(false)
    expect(t.notes).toEqual(['Removed a subagent’s worktree of sub/c4: it was merged into origin/main'])
    for (const c of t.copies.filter((_, i) => i !== 4)) expect(existsSync(c.path)).toBe(true)
  })

  it('removes a merged copy once its uncommitted file is gone, and never before', async () => {
    const t = sweptSpace()
    const copy = t.copies[6]!.path
    writeFileSync(join(copy, 'notes.txt'), 'not committed\n')
    await t.turns()
    t.mergeOnRemote('sub/c6')
    await t.turns()
    await t.turns()
    expect(existsSync(copy)).toBe(true)
    rmSync(join(copy, 'notes.txt'))
    await t.turns()
    expect(existsSync(copy)).toBe(false)
  })

  it('asks again about a branch whose remote ref went while the upstreams were being listed', async () => {
    const t = sweptSpace()
    await t.turns()
    await t.turns()
    // Merged on the remote; its branch there deleted, and pruned here, just after the next listing read it as present.
    sh(t.repo, 'merge', '-q', '--no-ff', '-m', 'Merge sub/c8', 'sub/c8')
    sh(t.repo, 'push', '-q', 'origin', 'main')
    t.whileListing(() => {
      execFileSync('git', ['-C', t.origin, 'update-ref', '-d', 'refs/heads/sub/c8'])
      sh(t.repo, 'update-ref', '-d', 'refs/remotes/origin/sub/c8')
    })
    await t.turns()
    expect(existsSync(t.copies[8]!.path)).toBe(false)
  })

  it('removes a copy at once when a Fetch finds its pull request merged', async () => {
    const t = sweptSpace()
    await t.turns()
    await t.turns()
    // Squash-merged on GitHub: its commits aren't on main, so only the pull request tells.
    t.mergePr('sub/c7', 42)
    await t.fetch()
    expect(existsSync(t.copies[7]!.path)).toBe(false)
    expect(t.notes).toEqual(['Removed a subagent’s worktree of sub/c7: its pull request #42 was merged; its branch sub/c7 stays, since git wouldn’t delete it'])
  })
})
