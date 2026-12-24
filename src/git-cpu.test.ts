// How many git processes the extension starts in a space with many subagent worktrees: opening the tab reads only what
// it shows, an agent's tool call reads only its own worktree again, a ref they share moving is seen without reading
// the rest, and never more than a few run at once. A space of 130 worktrees used to start about ten processes for each
// of them on every tool call (scripts/measure-git-cpu.mjs measures it).
import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ChatDetail, ExtensionContext, ExtensionHost, SpaceDetail, WorkerCheckoutDetail } from '@kothar/extension-api'
import { AT_ONCE, createGate } from './gate.ts'
import { createGitExtension, DETAILS_FIRST, DETAILS_MORE, LIVE_REFRESH_MS, MORE_ACTION, PANEL } from './index.ts'
import { parseStatus } from './repo-state.ts'

const WORKTREES = 30
let dir = ''
const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=T', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' })
let folder = ''
let lead = ''
const workers: WorkerCheckoutDetail[] = []

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'kothar-git-cpu-')))
  folder = join(dir, 'repo')
  mkdirSync(folder)
  sh(folder, 'init', '-q', '-b', 'main')
  writeFileSync(join(folder, 'a.txt'), 'one\n')
  sh(folder, 'add', '.')
  sh(folder, 'commit', '-q', '-m', 'first')
  lead = join(dir, 'work', 'repo')
  sh(folder, 'worktree', 'add', '-q', '-b', 'kothar/lead', lead, 'main')
  for (let i = 0; i < WORKTREES; i++) {
    const path = join(dir, 'workers', `w${i}`, 'repo')
    sh(folder, 'worktree', 'add', '-q', '-b', `sub/w${i}`, path, 'kothar/lead')
    writeFileSync(join(path, `w${i}.txt`), `${i}\n`)
    const state = i < 3 ? 'working' : i < 8 ? 'review' : 'kept'
    workers.push({ folder, path, branch: `sub/w${i}`, from: 'kothar/lead', worker: `sub${i}`, name: `Sub ${i}`, state })
  }
})
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
})

// A host that runs real git and counts it: every process, and the most running at once.
function counted() {
  const calls: string[][] = []
  let running = 0
  let peak = 0
  const run: ExtensionHost['run'] = (command, args, options) => {
    calls.push([command, ...args])
    if (command === 'gh') {
      // GitHub, faked: an open pull request for the first worktree's branch, a merged one for the second's.
      const all = args.includes('all')
      const prs = [
        { number: 2, title: 'Two', state: 'OPEN', url: 'u2', headRefName: 'sub/w0', isCrossRepository: false, statusCheckRollup: [{ conclusion: 'SUCCESS' }] },
        ...(all ? [{ number: 1, title: 'One', state: 'MERGED', url: 'u1', headRefName: 'sub/w1', isCrossRepository: false }] : []),
      ]
      return Promise.resolve({ code: 0, stdout: JSON.stringify(prs), stderr: '' })
    }
    running++
    peak = Math.max(peak, running)
    return new Promise((resolve) => {
      execFile(command, args, { cwd: options?.cwd, encoding: 'utf8', maxBuffer: 1 << 26 }, (error, stdout, stderr) => {
        running--
        resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr })
      })
    })
  }
  return { run, calls, peak: () => peak, reset: () => void calls.splice(0) }
}

function space() {
  let clock = 1_000_000
  const extension = createGitExtension({ now: () => clock })
  const git = counted()
  const at = new Date().toISOString()
  const chatOf = (id: string, extra: Partial<ChatDetail> = {}) => ({ id, title: id, status: 'idle', archived: false, keepsContext: true, folders: [folder], files: [], createdAt: at, ...extra }) as ChatDetail
  const leadChat = chatOf('space')
  const subs = workers.map((w) => chatOf(w.worker, { parentId: 'space', worker: true }))
  const chats = [leadChat, ...subs]
  const detail: SpaceDetail = { id: 'space', name: 'Space', workDir: join(dir, 'work'), folders: [{ path: folder, git: true }], checkouts: [{ folder, path: lead, branch: 'kothar/lead', from: 'main' }], workerCheckouts: workers }
  const refreshed: string[] = []
  const host = {
    run: git.run,
    space: () => detail,
    chats: () => chats,
    chat: (id: string) => chats.find((c) => c.id === id),
    refresh: (id: string) => refreshed.push(id),
    spaceValues: () => ({}),
    chatStorage: () => ({ dir, read: () => undefined, write: () => {}, append: () => {}, remove: () => {}, list: () => [] }),
    storage: { dir, read: () => undefined, write: () => {}, append: () => {}, remove: () => {}, list: () => [] },
    now: () => new Date(clock),
    note: () => {},
    error: () => {},
  } as unknown as ExtensionHost
  const context = { host, values: {} } as unknown as ExtensionContext
  const tab = extension.panels!.find((p) => p.id === PANEL)!
  const render = () => tab.render(leadChat, context)
  // Reads under way finish their bookkeeping a few microtasks after the draw that awaited them.
  const settled = () => new Promise((r) => setImmediate(r))
  const toolCall = (chat: ChatDetail, path: string, n: number) => {
    extension.onEvent!(chat, { type: 'tool.started', toolId: `t${n}`, name: 'Edit', kind: 'edit', summary: '', input: {} }, context)
    writeFileSync(join(path, `edit${n}.txt`), `${n}\n`)
    extension.onEvent!(chat, { type: 'tool.completed', toolId: `t${n}`, output: '', isError: false }, context)
  }
  const statuses = () => git.calls.filter((c) => c.includes('status')).map((c) => c[2])
  return { extension, git, render, settled, toolCall, statuses, refreshed, leadChat, subs, context, tab, tick: (ms: number) => (clock += ms) }
}

describe('git processes in a space with many subagent worktrees', () => {
  it('opening the tab reads its own folder and the first worktrees, and lists the rest by name', async () => {
    const t = space()
    const view = JSON.stringify(await t.render())
    // Its own folder, the three still working, and the first of the rest: those waiting for review, then kept ones.
    const read = 1 + 3 + DETAILS_FIRST
    expect(t.statuses()).toHaveLength(read)
    expect(t.statuses()).toEqual(expect.arrayContaining([...workers.slice(0, 8), ...workers.slice(8, 8 + DETAILS_FIRST - 5)].map((w) => w.path)))
    // Seven processes a worktree on a first read, and the repo's own few once; never more than a few at once.
    expect(t.git.calls.length).toBeLessThanOrEqual(read * 7 + 3)
    expect(t.git.peak()).toBeLessThanOrEqual(AT_ONCE)
    // Every worktree read has a row by its name; the rest are counted, one click from being read.
    for (const w of workers.slice(0, 3 + DETAILS_FIRST)) expect(view).toContain(`"label":"${w.name}"`)
    const rest = WORKTREES - 3 - DETAILS_FIRST
    expect(view).toContain(`${rest} more subagent worktrees not checked yet.`)
    expect(view).toContain(`Check ${Math.min(DETAILS_MORE, rest)} more`)
  })

  it("a subagent's tool call reads only its own worktree again, a few processes", async () => {
    const t = space()
    await t.render()
    await t.settled()
    t.git.reset()
    t.tick(LIVE_REFRESH_MS)
    t.toolCall(t.subs[0]!, workers[0]!.path, 1)
    expect(t.refreshed).toEqual(['sub0', 'space'])
    await t.render()
    expect(t.statuses()).toEqual([workers[0]!.path])
    expect(t.git.calls.length).toBeLessThanOrEqual(4)
  })

  it("the space's own tool call reads only its own folder again", async () => {
    const t = space()
    await t.render()
    await t.settled()
    t.git.reset()
    t.tick(LIVE_REFRESH_MS)
    t.toolCall(t.leadChat, lead, 2)
    await t.render()
    expect(t.statuses()).toEqual([lead])
  })

  it('a tool call starts no git at all until a tab draws', () => {
    const t = space()
    t.toolCall(t.subs[1]!, workers[1]!.path, 3)
    expect(t.git.calls).toHaveLength(0)
  })

  it('a commit to the branch the worktrees count from is seen in the ones shown, without a tool call there', async () => {
    const t = space()
    await t.render()
    await t.settled()
    sh(lead, 'commit', '-q', '--allow-empty', '-m', 'moves kothar/lead')
    t.git.reset()
    t.tick(LIVE_REFRESH_MS)
    t.toolCall(t.leadChat, lead, 4)
    await t.render()
    // The space's own folder for its tool call; each worktree shown because the base it counts from moved.
    expect(t.statuses()).toHaveLength(1 + 3 + DETAILS_FIRST)
    await t.settled()
    t.git.reset()
    t.tick(LIVE_REFRESH_MS)
    t.toolCall(t.leadChat, lead, 5)
    await t.render()
    expect(t.statuses()).toEqual([lead])
  })

  it('Show more reads the next worktrees', async () => {
    const t = space()
    await t.render()
    t.git.reset()
    await t.tab.onAction!({ name: MORE_ACTION }, t.leadChat, t.context)
    await t.render()
    expect(t.statuses()).toHaveLength(Math.min(DETAILS_MORE, WORKTREES - 3 - DETAILS_FIRST))
  })

  it("a redraw waits for the last one's reads, and then comes no sooner than they took", async () => {
    const t = space()
    t.toolCall(t.leadChat, lead, 6)
    expect(t.refreshed).toEqual(['space'])
    const drawing = t.render()
    t.tick(LIVE_REFRESH_MS)
    // While the first draw's reads run, more work only queues.
    t.toolCall(t.subs[0]!, workers[0]!.path, 7)
    expect(t.refreshed).toEqual(['space'])
    await drawing
    await t.settled()
    await t.settled()
    expect(t.refreshed.length).toBeGreaterThan(1)
  })
})

describe('Fetch in a space with many worktrees', () => {
  it('asks GitHub twice for the repo, not once a branch, and still finds each branch’s pull request', async () => {
    const t = space()
    await t.tab.onAction!({ name: 'fetch' }, t.leadChat, t.context)
    const gh = t.git.calls.filter((c) => c[0] === 'gh')
    expect(gh.map((c) => c.slice(1, 4))).toEqual([
      ['pr', 'list', '--state'],
      ['pr', 'list', '--state'],
    ])
    // No git process to name each worktree's branch: its HEAD file says.
    expect(t.git.calls.filter((c) => c.includes('symbolic-ref') && c.includes('HEAD'))).toEqual([])
    const view = JSON.stringify(await t.render())
    // The open one is a row of its own, by its title and number; the merged one isn't listed.
    expect(view).toContain('"label":"Two"')
    expect(view).toContain('#2 · ')
    expect(view).not.toContain('"label":"One"')
  })
})

// With Remove merged worktrees on, a sweep follows every turn of the lead or a subagent once the space is idle. It used
// to ask git about each worktree's upstream twice (its copy, then the work folder's other worktrees), about 500
// processes a tool call in a space of 130 worktrees.
describe('Remove merged worktrees in a space with many worktrees', () => {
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

describe('the gate', () => {
  it('runs at most its limit at once, the most urgent first', async () => {
    const gate = createGate(2)
    const order: string[] = []
    const opens: (() => void)[] = []
    const job = (name: string) => () =>
      new Promise<void>((resolve) => {
        order.push(name)
        opens.push(resolve)
      })
    const all = [gate.run(job('a'), 'later'), gate.run(job('b'), 'later'), gate.run(job('c'), 'later'), gate.run(job('d'), 'now'), gate.run(job('e'), 'soon')]
    expect(order).toEqual(['a', 'b'])
    expect(gate.running).toBe(2)
    opens.shift()!()
    await new Promise((r) => setImmediate(r))
    expect(order).toEqual(['a', 'b', 'd'])
    while (opens.length) {
      opens.shift()!()
      await new Promise((r) => setImmediate(r))
    }
    await Promise.all(all)
    expect(order).toEqual(['a', 'b', 'd', 'e', 'c'])
    expect(gate.peak).toBe(2)
  })

  it('a host through the gate keeps everything else of the host', async () => {
    const gate = createGate(1)
    const host = { run: async () => ({ code: 0, stdout: 'x', stderr: '' }), chat: (id: string) => id } as unknown as ExtensionHost
    const gated = gate.gated(host, 'now')
    expect(gated.chat('c')).toBe('c')
    expect((await gated.run('git', [])).stdout).toBe('x')
    expect(gate.gated(host, 'now')).toBe(gated)
  })
})

describe('git status, read once', () => {
  it('gives the branch, the upstream counts and each file’s state', () => {
    const out = [
      '# branch.oid 1234567890123456789012345678901234567890',
      '# branch.head feat/x',
      '# branch.upstream origin/feat/x',
      '# branch.ab +2 -1',
      '1 M. N... 100644 100644 100644 aaa bbb staged.txt',
      '1 .M N... 100644 100644 100644 aaa bbb changed file.txt',
      '1 MM N... 100644 100644 100644 aaa bbb both.txt',
      '2 R. N... 100644 100644 100644 aaa bbb R100 new.txt',
      'old.txt',
      'u UU N... 100644 100644 100644 100644 a b c conflict.txt',
      '? z.txt',
      '? a b.txt',
      '',
    ].join('\0')
    const s = parseStatus(out)
    expect(s.head).toBe('1234567890123456789012345678901234567890')
    expect(s.branch).toBe('feat/x')
    expect(s.ab).toEqual({ ahead: 2, behind: 1 })
    expect([...s.staged].sort()).toEqual(['both.txt', 'new.txt', 'staged.txt'])
    expect([...s.unstaged].sort()).toEqual(['both.txt', 'changed file.txt', 'conflict.txt'])
    expect(s.unmerged).toEqual(['conflict.txt'])
    expect(s.untracked).toEqual(['a b.txt', 'z.txt'])
  })

  it('a repo with no commits, and one with no branch', () => {
    const empty = parseStatus('# branch.oid (initial)\0# branch.head main\0')
    expect(empty.branch).toBe('main')
    expect(empty.head).toBeUndefined()
    expect(parseStatus('# branch.oid abc\0# branch.head (detached)\0').branch).toBe('HEAD')
  })
})
