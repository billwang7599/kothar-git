import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { until as waitUntil } from '@kothar/core/test-wait'
import type { ChatDetail, ExtensionContext, ExtensionHost, ExtensionView, SpaceDetail } from '@kothar/extension-api'
import { createFakeAdapter, type FakeStep } from '@kothar/core/fake'
import { startCore } from '@kothar/core/main'
import type { ClientMessage, CoreMessage, Machine, SessionOptions } from '@kothar/core/shared'
import { sandboxingMachine } from '@kothar/core/test-machine'
import { checksOf, createGitExtension, diffOf, LIVE_REFRESH_MS, noteText, parseNumstat, repoState, REVIEW, targetsOf, type RepoState } from './index.ts'
import { shInTurn } from './review-kit.test-helper.ts'

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function tempDir() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kothar-git-')))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const until = (check: () => boolean) => waitUntil(check, { tries: 600 })

const sh = shInTurn

function repo() {
  const dir = tempDir()
  sh(dir, 'init', '-q', '-b', 'main')
  writeFileSync(join(dir, 'a.txt'), 'one\ntwo\n')
  writeFileSync(join(dir, 'b.txt'), 'bee\n')
  sh(dir, 'add', '.')
  sh(dir, 'commit', '-q', '-m', 'first')
  return dir
}

type Gh = (args: string[]) => { code: number | null; stdout: string; stderr: string }
const noGh: Gh = () => ({ code: null, stdout: '', stderr: 'spawn gh ENOENT' })

// A core on the fake engine with the Git extension on. `work` runs at each session's start, in its checkout, as the
// agent.
async function start(work: (cwd: string) => void = () => {}, gh: Gh = noGh, clock = { now: 0 }, garage = tempDir()) {
  const ghCalls: string[][] = []
  const gitCalls: string[][] = []
  const machine: Machine = {
    ...sandboxingMachine,
    run: (command, args, options) => {
      if (command === 'git') gitCalls.push(args)
      if (command !== 'gh') return sandboxingMachine.run(command, args, options)
      ghCalls.push(args)
      return Promise.resolve(gh(args))
    },
  }
  const script = (options: SessionOptions): FakeStep[] => {
    work(options.cwd)
    return [{ type: 'text.completed', text: 'Done' }]
  }
  const extension = createGitExtension({ now: () => clock.now })
  const env = { KOTHAR_ENGINE: 'fake', KOTHAR_GARAGE: garage, KOTHAR_WORK: join(garage, 'work'), KOTHAR_PORT: '0' }
  const kothar = await startCore({ env, adapters: [createFakeAdapter(script, 0)], extensions: [extension], machine })
  cleanups.push(() => kothar.close(true))
  const { core } = kothar
  // These tests are about checkouts: a new install edits git folders in place.
  core.handle({ type: 'gitMode.set', mode: 'worktree' }, () => {})
  const messages: CoreMessage[] = []
  core.onMessage((m) => messages.push(m))
  const replies: CoreMessage[] = []
  const handle = (m: ClientMessage) => core.handle(m, (r) => replies.push(r))
  handle({ type: 'extension.setEnabled', extensionId: 'git', enabled: true })
  const create = (name: string, folders: string[] = []) => {
    handle({ type: 'chat.create', name, folders })
    return core.chats().findLast((c) => c.name === name)!.id
  }
  const chat = (id: string) => core.chats().find((c) => c.id === id)!
  const send = async (chatId: string) => {
    handle({ type: 'chat.send', chatId, text: 'Go' })
    await until(() => chat(chatId).status === 'idle' && chat(chatId).entries.some((e) => e.type === 'turn.completed'))
  }
  const tabs = (chatId: string) => {
    handle({ type: 'context.get', chatId })
    const listed = replies.findLast((m) => m.type === 'chat.extensions' && m.chatId === chatId)
    return listed?.type === 'chat.extensions' ? listed.panels.filter((p) => p.placement !== 'popup').map((p) => p.title) : []
  }
  const views = () => messages.filter((m) => m.type === 'extension.panel')
  type Action = Pick<Extract<ClientMessage, { type: 'extension.panel.action' }>, 'action'>
  const panel = async (chatId: string, message?: Action, id = 'changes') => {
    const seen = views().length
    if (message) handle({ type: 'extension.panel.action', chatId, extension: 'git', panel: id, ...message })
    else handle({ type: 'extension.panel.get', chatId, extension: 'git', panel: id })
    await until(() => views().slice(seen).some((v) => v.type === 'extension.panel' && v.panel === id))
    const shown = views().findLast((v) => v.type === 'extension.panel' && v.panel === id)
    if (shown?.type !== 'extension.panel') throw new Error('no view')
    if (shown.error) throw new Error(shown.error)
    return shown.view!
  }
  // The tab's Fetch, pressed, and the tab once it's done (its button reads Fetch again, not Fetching…).
  const fetch = async (chatId: string) => {
    const seen = views().length
    handle({ type: 'extension.panel.action', chatId, extension: 'git', panel: 'changes', action: { name: 'fetch' } })
    const done = () =>
      views()
        .slice(seen)
        .findLast((v) => v.type === 'extension.panel' && v.panel === 'changes' && v.chatId === chatId && headerOf(v.view)?.some((b) => b.label === 'Fetch'))
    await until(() => !!done())
    return done()!.view!
  }
  return { core, garage, handle, create, chat, send, tabs, panel, fetch, ghCalls, gitCalls, messages, close: () => kothar.close(true) }
}

const headerOf = (view: ExtensionView | undefined) => (view?.type === 'stack' ? view.header : undefined)
// git and gh commands that reach past this computer.
const NETWORK_GIT = new Set(['fetch', 'pull', 'push', 'ls-remote', 'remote update'])
const networkGit = (calls: string[][]) => calls.filter((args) => NETWORK_GIT.has(args[2] ?? ''))

// Every piece of text in a view, in order, for checking what the tab says.
function textOf(view: ExtensionView): string[] {
  switch (view.type) {
    case 'stack':
      return [...(view.group ? [view.group] : []), ...view.children.flatMap(textOf)]
    case 'row':
      return view.children.flatMap(textOf)
    case 'card':
      return [view.title, ...(view.badges ?? []).map((b) => b.text), ...view.children.flatMap(textOf)]
    case 'section':
      return [
        view.title,
        ...(view.badges ?? []).map((b) => b.text),
        ...(view.buttons ?? []).flatMap(textOf),
        ...view.children.flatMap(textOf),
      ]
    case 'split':
      return [...textOf(view.side), ...textOf(view.main)]
    case 'diff':
      return [view.text]
    case 'list':
      return view.items.flatMap((i) => [i.label, ...(i.detail ? [i.detail] : [])])
    case 'heading':
    case 'text':
    case 'badge':
    case 'empty':
    case 'code':
      return [view.text]
    case 'link':
    case 'notice':
      return [view.text]
    case 'segmented':
      return view.options.map((o) => o.label)
    case 'button':
      return [view.label]
    default:
      return []
  }
}

describe('the Git tab', () => {
  it('shows only for spaces with a git folder', async () => {
    const t = await start()
    expect(t.tabs(t.create('Plain', [tempDir()]))).toEqual([])
    expect(t.tabs(t.create('Repo', [repo()]))).toEqual(['Git'])
    t.handle({ type: 'extension.setEnabled', extensionId: 'git', enabled: false })
    expect(t.tabs(t.create('Off', [repo()]))).toEqual([])
  })

  it('shows the folder itself before the first message checks it out, as one row in Changes being made now', async () => {
    const dir = repo()
    writeFileSync(join(dir, 'a.txt'), 'one\n')
    const t = await start()
    const id = t.create('Repo', [dir])
    const view = await t.panel(id)
    // One row, named for what it is, its size on the line under it; no file rows and no buttons in it.
    const rows = rowsIn(view)
    expect(rows.map((r) => [r.label, r.description])).toEqual([['Your folder', '1 file · +0 −1 · not committed']])
    expect(rows[0]).toMatchObject({ popup: REVIEW, action: { name: 'open', value: { kind: 'worktree', path: dir } } })
    // Pull requests waits for a Fetch, and says so.
    expect(sectionsIn(view).map((s) => s.title)).toEqual(['Changes being made now', 'Pull requests'])
    expect(textOf(view)).toContain('Press Fetch above to see this repo’s open pull requests. Nothing is asked of GitHub until you do.')
    // Fetch, then Read git again as an icon, sit on the tab's title line; nothing to stage, commit or push anywhere.
    expect(headerOf(view)).toEqual([
      expect.objectContaining({ label: 'Fetch', variant: 'ghost', action: { name: 'fetch' } }),
      expect.objectContaining({ label: 'Read git again', icon: 'refresh' }),
    ])
    // One Fetch in the whole tab.
    expect(buttonsIn(view)).not.toContain('Fetch')
    expect(buttonsIn(view).some((b) => /stage|commit|push|checks|try it|delete/i.test(b))).toBe(false)
  })

  it("notes the turn's changes, and a row opens the review on them: what it is, every diff, and its own commits", async () => {
    const dir = repo()
    const t = await start((cwd) => {
      writeFileSync(join(cwd, 'b.txt'), 'bee\nsee\n')
      sh(cwd, 'commit', '-q', '-am', 'more')
      writeFileSync(join(cwd, 'a.txt'), 'one\n2\n')
      writeFileSync(join(cwd, 'new.txt'), 'fresh\n')
    })
    const id = t.create('Repo', [dir])
    await t.send(id)
    await until(() => t.chat(id).entries.some((e) => e.type === 'extension.note'))
    const branch = t.chat(id).worktrees![dir]!.branch
    expect(t.chat(id).entries.findLast((e) => e.type === 'extension.note')).toMatchObject({
      text: `3 files changed on ${branch}`,
      extension: 'git',
      panel: 'changes',
    })
    const view = await t.panel(id)
    const [row] = rowsIn(view)
    expect(row!.description).toBe('3 files · +3 −1 · partly committed')
    await t.panel(id, { action: row!.action! })
    const review = await t.panel(id, undefined, REVIEW)
    expect(review.type).toBe('split')
    expect(textOf(review)).toEqual(expect.arrayContaining(['This space’s worktree', 'All changes · 3 files', 'By commit · 1']))
    expect(diffIn(review, 'a.txt')!.text).toContain('+2')
    expect(diffIn(review, 'b.txt')!.text).toContain('+see')
    expect(diffIn(review, 'new.txt')!.text).toContain('+fresh')
    expect(sectionsIn(review).find((s) => s.key === 'uncommitted:a.txt')!.badges).toContainEqual({ text: 'not committed', tone: 'muted' })
    // By commit lists its one commit, with that commit's diff.
    const commits = await t.panel(id, { action: { name: 'view', value: 'commits' } }, REVIEW)
    expect(checkoutsIn(commits).map((r) => r.label)).toContain('more')
    expect(diffIn(commits)!.text).toContain('+see')
    // A file picked in the side opens on all changes, scrolled to it.
    await t.panel(id, { action: { name: 'goto', value: 'committed:b.txt' } }, REVIEW)
    const b = await t.panel(id, undefined, REVIEW)
    expect(sectionsIn(b).find((v) => v.key === 'committed:b.txt')).toMatchObject({ open: true, goTo: expect.any(String) })
  })

  it('notes nothing after a turn that changed no files', async () => {
    const t = await start()
    const id = t.create('Repo', [repo()])
    await t.send(id)
    // real-time: absence check: no note after a turn that changed nothing
    await new Promise((r) => setTimeout(r, 100))
    expect(t.chat(id).entries.some((e) => e.type === 'extension.note')).toBe(false)
  })

  it('asks GitHub only once the user fetches, keeps what it found until the next Fetch, and says how old it is', async () => {
    const clock = { now: 0 }
    const pr = { number: 7, title: 'Fix it', headRefName: 'feat/fix', url: 'https://github.com/o/r/pull/7', statusCheckRollup: [{ conclusion: 'SUCCESS' }] }
    const t = await start(() => {}, (args) => ({ code: 0, stdout: args[1] === 'list' ? JSON.stringify([pr]) : '{}', stderr: '' }), clock)
    const dir = repo()
    sh(dir, 'branch', 'feat/fix')
    const id = t.create('Repo', [dir])
    const before = await t.panel(id)
    // Nothing from GitHub until the user asks: no call, and the empty part says what Fetch does.
    expect(t.ghCalls).toEqual([])
    expect(textOf(before)).not.toContain('Fix it')
    await t.fetch(id)
    expect(t.ghCalls.map((args) => args.slice(0, 2))).toEqual([
      ['pr', 'list'],
      ['pr', 'view'],
    ])
    // Time passing, Read git again and a whole turn don't ask GitHub again; the list says how old it is.
    clock.now += 5 * 60_000
    const later = await t.panel(id)
    expect(rowsIn(later).find((r) => r.label === 'Fix it')).toMatchObject({ description: expect.stringMatching(/^#7 · Based on main · /), popup: REVIEW })
    expect(textOf(later)).toContain('Open on GitHub as of your last Fetch, 5\u00a0min\u00a0ago. Newest first.')
    await t.panel(id, { action: { name: 'refresh' } })
    await t.send(id)
    await t.panel(id)
    expect(t.ghCalls).toHaveLength(2)
    await t.fetch(id)
    expect(t.ghCalls).toHaveLength(4)
  })

  it('runs no git fetch and no gh until the user presses Fetch: not on draws, turns, edits, cleanup, Read git again or the review', async () => {
    // A real remote (a bare repo on disk), so a fetch would work if anything tried one.
    const origin = tempDir()
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
    const dir = repo()
    sh(dir, 'remote', 'add', 'origin', origin)
    sh(dir, 'push', '-q', '-u', 'origin', 'main')
    sh(dir, 'branch', 'feat/side')
    const t = await start((cwd) => {
      writeFileSync(join(cwd, 'a.txt'), 'changed\n')
      sh(cwd, 'commit', '-q', '-am', 'work')
    }, () => ({ code: 0, stdout: '[]', stderr: '' }))
    const id = t.create('Repo', [dir])
    await t.panel(id)
    await t.send(id)
    await until(() => t.chat(id).entries.some((e) => e.type === 'extension.note'))
    await t.send(id)
    await t.panel(id)
    await t.panel(id, { action: { name: 'refresh' } })
    await t.panel(id, { action: { name: 'open', value: { kind: 'worktree', path: t.chat(id).worktrees![dir]!.path } } })
    await t.panel(id, undefined, REVIEW)
    await t.panel(id, { action: { name: 'refresh' } }, REVIEW)
    // Cleanup is on by default and ran after both turns.
    expect(t.ghCalls).toEqual([])
    expect(networkGit(t.gitCalls)).toEqual([])
    await t.fetch(id)
    expect(networkGit(t.gitCalls).map((args) => args.slice(2))).toEqual([['fetch', '--prune', '--quiet']])
    expect(t.ghCalls.map((args) => args.slice(0, 2))).toEqual([
      ['pr', 'list'],
      ['pr', 'view'],
    ])
  })

  it('shows Fetching… while it runs, then a clear error with Try again when offline or signed out of gh', async () => {
    let release = () => {}
    const held = new Promise<void>((r) => (release = r))
    let signedIn = false
    const gh = ((args: string[]) =>
      held.then(() =>
        signedIn
          ? { code: 0, stdout: args[1] === 'list' ? '[]' : '', stderr: '' }
          : { code: 4, stdout: '', stderr: 'To get started with GitHub CLI, please run:  gh auth login' },
      )) as unknown as Gh
    const origin = tempDir()
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
    const dir = repo()
    sh(dir, 'remote', 'add', 'origin', origin)
    const t = await start(() => {}, gh)
    const id = t.create('Repo', [dir])
    await t.panel(id)
    const seen = t.messages.length
    t.handle({ type: 'extension.panel.action', chatId: id, extension: 'git', panel: 'changes', action: { name: 'fetch' } })
    const busy = () =>
      t.messages.slice(seen).some((m) => m.type === 'extension.panel' && m.panel === 'changes' && headerOf(m.view)?.some((b) => b.type === 'button' && b.label === 'Fetching…' && b.disabled))
    await until(busy)
    release()
    await until(() => t.messages.slice(seen).some((m) => m.type === 'extension.panel' && m.panel === 'changes' && JSON.stringify(m.view).includes('Not signed in to GitHub')))
    const failed = await t.panel(id)
    expect(viewsIn(failed)).toContainEqual({
      type: 'notice',
      tone: 'error',
      text: 'Not signed in to GitHub. Run gh auth login in Terminal, then fetch again.',
      buttons: [{ type: 'button', label: 'Try again', variant: 'normal', action: { name: 'fetch' } }],
    })
    // Signed in, Try again clears it.
    signedIn = true
    const fixed = await t.fetch(id)
    expect(viewsIn(fixed).some((v) => v.type === 'notice')).toBe(false)
  })

  it('says so plainly when the remote can’t be reached', async () => {
    const dir = repo()
    sh(dir, 'remote', 'add', 'origin', 'https://example.invalid/repo.git')
    const t = await start(undefined, () => ({ code: 0, stdout: '[]', stderr: '' }))
    const id = t.create('Repo', [dir])
    const view = await t.fetch(id)
    const notice = viewsIn(view).find((v) => v.type === 'notice')
    expect(notice).toMatchObject({ tone: 'error', buttons: [expect.objectContaining({ label: 'Try again' })] })
    expect((notice as { text: string }).text).toMatch(/^Couldn’t reach the remote|^The remote refused/)
  })

  it('shows no error without gh, and lists no pull request', async () => {
    const t = await start()
    const id = t.create('Repo', [repo()])
    const view = await t.panel(id)
    expect(viewsIn(view).some((v) => v.type === 'notice')).toBe(false)
    expect(rowsIn(view).filter((r) => (r.action?.value as { kind?: string } | undefined)?.kind === 'branch')).toEqual([])
  })
})

describe('reading git, edge cases', () => {
  const run = sandboxingMachine.run.bind(sandboxingMachine) as never

  it('reads a repo with no commits yet: its branch and its new files', async () => {
    const dir = tempDir()
    sh(dir, 'init', '-q', '-b', 'trunk')
    writeFileSync(join(dir, 'first.txt'), 'hi\n')
    const state = await repoState(run, { folder: dir, path: dir })
    expect(state.error).toBeUndefined()
    expect(state).toMatchObject({ branch: 'trunk', uncommitted: [{ path: 'first.txt', untracked: true }] })
  })

  it('says plainly when a folder is gone or is no repo', async () => {
    const dir = tempDir()
    expect((await repoState(run, { folder: dir, path: dir })).error).toBe(`Not a git repository: ${dir}`)
    const gone = join(dir, 'gone')
    expect((await repoState(run, { folder: gone, path: gone })).error).toBe(`Folder not found: ${gone}`)
  })

  it("counts a subagent's copy from its own start, not the work waiting for review below it", async () => {
    // The space's branch, then others' work waiting for review on a branch above it, then the subagent's copy moved
    // on top of that, with one file of its own committed and one not yet.
    const dir = repo()
    sh(dir, 'checkout', '-q', '-b', 'kothar/app')
    sh(dir, 'checkout', '-q', '-b', 'others')
    for (const name of ['x1.txt', 'x2.txt', 'x3.txt']) writeFileSync(join(dir, name), `${name}\n`)
    sh(dir, 'add', '.')
    sh(dir, 'commit', '-q', '-m', 'others')
    const start = sh(dir, 'rev-parse', 'HEAD').trim()
    sh(dir, 'checkout', '-q', '-b', 'helper')
    writeFileSync(join(dir, 'own.txt'), 'mine\n')
    sh(dir, 'add', '.')
    sh(dir, 'commit', '-q', '-m', 'own')
    writeFileSync(join(dir, 'a.txt'), 'one\nTWO\n')
    const checkout = { folder: dir, path: dir, branch: 'helper', from: 'kothar/app' }
    const paths = (state: RepoState) => state.committed.map((f) => f.path).sort()

    // A report from before countFrom counts from the space's branch, as before: the others' three files too.
    expect(paths(await repoState(run, { folder: dir, path: dir, checkout }))).toEqual(['own.txt', 'x1.txt', 'x2.txt', 'x3.txt'])

    const state = await repoState(run, { folder: dir, path: dir, checkout: { ...checkout, countFrom: start } })
    expect(paths(state)).toEqual(['own.txt'])
    expect(state.uncommitted.map((f) => f.path)).toEqual(['a.txt'])
    // The card's line and its file's diff agree with the count.
    // The diff of its own file reads from that start too.
    expect(await diffOf(run, state, 'committed', 'own.txt')).toContain('+mine')

    // A start rewritten away (the copy's branch rebuilt since) falls back to the space's branch rather than failing.
    const gone = { ...checkout, countFrom: '0123456789abcdef0123456789abcdef01234567' }
    expect(paths(await repoState(run, { folder: dir, path: dir, checkout: gone }))).toEqual(['own.txt', 'x1.txt', 'x2.txt', 'x3.txt'])
  })

  it('names the commit of a detached checkout instead of calling it HEAD', async () => {
    const dir = repo()
    const sha = sh(dir, 'rev-parse', '--short=7', 'HEAD').trim()
    sh(dir, 'checkout', '-q', '--detach')
    const state = await repoState(run, { folder: dir, path: dir })
    expect(state.detached).toBe(sha)
  })
})

describe('during a turn', () => {
  it("draws the tab again after the agent's shell commands and edits, at most every LIVE_REFRESH_MS", async () => {
    vi.useFakeTimers()
    cleanups.push(() => void vi.useRealTimers())
    const extension = createGitExtension({ now: () => Date.now() })
    const refreshed: (string | undefined)[] = []
    const chat = { id: 's1', keepsContext: true } as ChatDetail
    const host = { refresh: (id?: string) => refreshed.push(id), chat: () => chat, space: () => undefined }
    const context = { host } as unknown as ExtensionContext
    const tool = (toolId: string, kind: 'shell' | 'edit' | 'read') => {
      extension.onEvent!(chat, { type: 'tool.started', toolId, name: 'T', kind, summary: '', input: {} }, context)
      extension.onEvent!(chat, { type: 'tool.completed', toolId, output: '', isError: false }, context)
    }
    tool('r1', 'read')
    expect(refreshed).toEqual([])
    tool('t1', 'shell')
    expect(refreshed).toEqual(['s1'])
    tool('t2', 'edit')
    tool('t3', 'shell')
    expect(refreshed).toEqual(['s1'])
    vi.advanceTimersByTime(LIVE_REFRESH_MS)
    expect(refreshed).toEqual(['s1', 's1'])
    vi.advanceTimersByTime(LIVE_REFRESH_MS * 2)
    expect(refreshed).toEqual(['s1', 's1'])
  })

  it("draws a space's tabs once for all its subagents' work, not once for each", () => {
    vi.useFakeTimers()
    cleanups.push(() => void vi.useRealTimers())
    const extension = createGitExtension({ now: () => Date.now() })
    const refreshed: (string | undefined)[] = []
    const subs = Array.from({ length: 8 }, (_, i) => ({ id: `sub${i}`, parentId: 'lead', keepsContext: true }) as ChatDetail)
    const host = { refresh: (id?: string) => refreshed.push(id), chat: () => true, space: () => undefined }
    const context = { host } as unknown as ExtensionContext
    const edit = (chat: ChatDetail, toolId: string) => {
      extension.onEvent!(chat, { type: 'tool.started', toolId, name: 'T', kind: 'edit', summary: '', input: {} }, context)
      extension.onEvent!(chat, { type: 'tool.completed', toolId, output: '', isError: false }, context)
    }
    edit(subs[0]!, 'a')
    expect(refreshed).toEqual(['sub0', 'lead'])
    // The other seven edit, and the first ends its turn, within LIVE_REFRESH_MS: one redraw, of each chat once.
    subs.slice(1).forEach((sub, i) => edit(sub, `b${i}`))
    void extension.onTurnCompleted!({ chat: subs[0]! } as never, { host, values: {} } as unknown as ExtensionContext)
    expect(refreshed).toHaveLength(2)
    vi.advanceTimersByTime(LIVE_REFRESH_MS)
    expect(refreshed.slice(2).sort()).toEqual(['lead', ...subs.map((s) => s.id)].sort())
  })
})

describe('reading git once', () => {
  it('the tab and its review draw from one read of the repo', async () => {
    const dir = repo()
    const t = await start()
    const id = t.create('Repo', [dir])
    writeFileSync(join(dir, 'a.txt'), 'one\nTWO\n')
    const reads = () => t.gitCalls.filter((args) => args[3] === 'status').length
    await t.panel(id)
    expect(reads()).toBe(1)
    await t.panel(id, { action: { name: 'open', value: { kind: 'worktree', path: dir } } })
    const review = await t.panel(id, undefined, REVIEW)
    expect(reads()).toBe(1)
    expect(textOf(review).find((text) => text.startsWith('diff --git'))).toContain('+TWO')
    // Refresh reads it again.
    await t.panel(id, { action: { name: 'refresh' } })
    expect(reads()).toBe(2)
  })
})

describe('reading git', () => {
  it('counts commits ahead of and behind the upstream', async () => {
    const origin = tempDir()
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
    const dir = repo()
    sh(dir, 'remote', 'add', 'origin', origin)
    sh(dir, 'push', '-q', '-u', 'origin', 'main')
    const other = tempDir()
    execFileSync('git', ['clone', '-q', origin, other])
    writeFileSync(join(other, 'c.txt'), 'c\n')
    sh(other, 'add', '.')
    sh(other, 'commit', '-q', '-m', 'theirs')
    sh(other, 'push', '-q')
    sh(dir, 'fetch', '-q')
    sh(dir, 'commit', '-q', '--allow-empty', '-m', 'mine')
    sh(dir, 'commit', '-q', '--allow-empty', '-m', 'mine again')
    const state = await repoState(sandboxingMachine.run.bind(sandboxingMachine) as never, { folder: dir, path: dir })
    expect(state).toMatchObject({ branch: 'main', upstream: 'origin/main', ahead: 2, behind: 1 })
  })

  it('reads numstat, CI rollups and the note', () => {
    expect(parseNumstat('3\t1\ta.ts\n-\t-\timg.png\n')).toEqual([
      { path: 'a.ts', added: 3, removed: 1 },
      { path: 'img.png', binary: true },
    ])
    expect(checksOf([])).toBeUndefined()
    expect(checksOf([{ conclusion: 'SUCCESS' }, { conclusion: 'SKIPPED' }])).toBe('passing')
    expect(checksOf([{ conclusion: 'SUCCESS' }, { conclusion: 'FAILURE' }])).toBe('failing')
    expect(checksOf([{ state: 'PENDING' }])).toBe('running')
    expect(noteText([{ branch: 'feat/x', files: 0 }])).toBeUndefined()
    expect(noteText([{ branch: 'feat/x', files: 1 }])).toBe('1 file changed on feat/x')
    expect(noteText([
      { branch: 'feat/x', files: 3 },
      { branch: 'other', files: 0 },
      { branch: 'feat/y', files: 2 },
    ])).toBe('3 files changed on feat/x, 2 on feat/y')
  })
})

describe("subagents' own checkouts", () => {
  it('lists them after the space’s, labelled, and shows a subagent only its own', () => {
    const [mine, theirs, space] = [repo(), repo(), repo()]
    const detail: SpaceDetail = {
      id: 's1',
      name: 'App',
      folders: [{ path: '/repo', git: true }],
      checkouts: [{ folder: '/repo', path: space, branch: 'kothar/app' }],
      workerCheckouts: [
        { folder: '/repo', path: mine, branch: 'kothar-worker/app/w1-a', from: 'kothar/app', worker: 'w1', name: 'A', state: 'working' },
        { folder: '/repo', path: theirs, branch: 'kothar-worker/app/w2-b', from: 'kothar/app', worker: 'w2', name: 'B', state: 'review' },
        { folder: '/repo', path: join(theirs, 'gone'), branch: 'x', from: 'kothar/app', worker: 'w3', name: 'C', state: 'kept' },
      ],
    }
    const host = { space: () => detail } as unknown as ExtensionHost
    expect(targetsOf(host, 's1').map((t) => [t.path, t.label])).toEqual([
      [space, undefined],
      [mine, 'A'],
      [theirs, 'B'],
    ])
    // A title that is the whole name needs no hint.
    expect(targetsOf(host, 's1')[2]!.about).toBeUndefined()
    expect(targetsOf(host, 'w1')).toEqual([
      {
        folder: '/repo',
        path: mine,
        checkout: { folder: '/repo', path: mine, branch: 'kothar-worker/app/w1-a', from: 'kothar/app' },
        label: 'A',
        stands: 'working',
      },
    ])
  })
})

describe('folders that are not repos', () => {
  const spaceOf = (detail: Partial<SpaceDetail>) => {
    const chatStorage = () => ({ read: () => undefined })
    const host = { chatStorage, space: () => ({ id: 's1', name: 'App', folders: [], checkouts: [], ...detail }) } as unknown as ExtensionHost
    const panel = createGitExtension().panels!.find((p) => p.id === 'changes')!
    const shown = () => panel.shown!({ id: 's1', keepsContext: true } as ChatDetail, { host } as unknown as ExtensionContext)
    return { targets: () => targetsOf(host, 's1').map((t) => t.path), shown }
  }
  const staleWorktree = () => {
    const dir = tempDir()
    writeFileSync(join(dir, '.git'), `gitdir: ${join(dir, 'pruned', '.git', 'worktrees', 'x')}\n`)
    return dir
  }

  it('skips a worktree whose admin folder was pruned, and a plain folder, and keeps a real repo', () => {
    const [stale, plain, real] = [staleWorktree(), tempDir(), repo()]
    const { targets, shown } = spaceOf({
      folders: [{ path: plain, git: true }],
      checkouts: [{ folder: '/repo', path: real, branch: 'kothar/app' }],
      workerCheckouts: [{ folder: '/repo', path: stale, branch: 'w', from: 'kothar/app', worker: 'w1', name: 'A', state: 'kept' }],
    })
    expect(targets()).toEqual([real])
    expect(shown()).toBe(true)
  })

  it('keeps a linked worktree whose admin folder is there', () => {
    const main = repo()
    const linked = join(tempDir(), 'linked')
    sh(main, 'worktree', 'add', '-q', '-b', 'feat', linked)
    expect(spaceOf({ checkouts: [{ folder: main, path: linked, branch: 'feat' }] }).targets()).toEqual([linked])
  })

  it('hides the tab when no repo is left', () => {
    const plain = tempDir()
    mkdirSync(join(plain, 'src'))
    const { targets, shown } = spaceOf({
      folders: [{ path: plain, git: true }],
      workerCheckouts: [{ folder: '/repo', path: staleWorktree(), branch: 'w', from: 'main', worker: 'w1', name: 'A', state: 'review' }],
    })
    expect(targets()).toEqual([])
    expect(shown()).toBe(false)
  })

  it("still shows a repo's own git error, and a user's folder that went missing", async () => {
    const real = repo()
    writeFileSync(join(real, '.git', 'HEAD'), 'garbage\n')
    const gone = join(tempDir(), 'moved')
    const { targets } = spaceOf({ folders: [{ path: real, git: true }, { path: gone, git: true }] })
    expect(targets()).toEqual([real, gone])
    const run = sandboxingMachine.run.bind(sandboxingMachine) as never
    expect((await repoState(run, { folder: real, path: real })).error).toBeTruthy()
  })
})

// Every view in a tree, depth first.
function viewsIn(view: ExtensionView): ExtensionView[] {
  const kids =
    view.type === 'stack' || view.type === 'row' || view.type === 'card'
      ? view.children
      : view.type === 'section'
        ? [...(view.buttons ?? []), ...view.children]
        : view.type === 'split'
          ? [view.side, view.main]
          : []
  return [view, ...kids.flatMap(viewsIn)]
}
// List rows anywhere in a view: the tab's rows, the review's files and commits.
const checkoutsIn = (view: ExtensionView) => viewsIn(view).flatMap((v) => (v.type === 'list' ? v.items : []))
// The tab's rows that open a review.
const rowsIn = (view: ExtensionView) => checkoutsIn(view).filter((r) => r.action?.name === 'open')
const sectionsIn = (view: ExtensionView) => viewsIn(view).filter((v): v is Extract<ExtensionView, { type: 'section' }> => v.type === 'section')
// The first diff in a view, or the one in a file's section.
const diffIn = (view: ExtensionView, file?: string) => {
  const within = file === undefined ? view : sectionsIn(view).find((s) => s.title === file)
  return within ? (viewsIn(within).find((v) => v.type === 'diff') as Extract<ExtensionView, { type: 'diff' }> | undefined) : undefined
}
const buttonsIn = (view: ExtensionView) => viewsIn(view).flatMap((v) => (v.type === 'button' ? [v.label] : []))

describe('review comments', () => {
  // The review of the space's own folder, opened from its row.
  const openReview = async (t: Awaited<ReturnType<typeof start>>, id: string, dir: string) => {
    await t.panel(id)
    await t.panel(id, { action: { name: 'open', value: { kind: 'worktree', path: dir } } })
    return t.panel(id, undefined, REVIEW)
  }

  it('adds, edits and deletes comments on the lines the user saw, kept in a file that outlives the core', async () => {
    const dir = repo()
    writeFileSync(join(dir, 'a.txt'), 'one\nTWO\nthree\n')
    const t = await start()
    const id = t.create('Repo', [dir])
    const opened = await openReview(t, id, dir)
    const diff = diffIn(opened, 'a.txt')!
    // The comment action names the very diff drawn, so a comment lands on the text the user saw.
    expect(diff).toMatchObject({ comment: `comment@${diff.key}`, remove: 'uncomment', comments: [] })
    const lines = diff.text.split('\n')
    const added = lines.indexOf('+TWO')
    // Two lines: the removed "two" and the added "TWO".
    await t.panel(id, { action: { name: diff.comment!, value: { start: added - 1, end: added, text: 'Keep it lower case' } } }, REVIEW)
    const commented = await t.panel(id, undefined, REVIEW)
    expect(diffIn(commented, 'a.txt')!.comments).toEqual([{ id: expect.any(String), text: 'Keep it lower case', start: added - 1, end: added }])
    // Waiting, with Send beside the files, and on the tab's title line.
    expect(textOf(commented)).toEqual(expect.arrayContaining(['1 comment waiting', 'Send 1 comment']))
    expect(headerOf(await t.panel(id))?.[0]).toMatchObject({ label: 'Send 1 comment', variant: 'primary', action: { name: 'send' } })
    const file = join(t.garage, 'chats', id, 'review-comments.json')
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    expect(saved).toEqual([
      expect.objectContaining({ path: dir, group: 'uncommitted', file: 'a.txt', side: 'new', start: 2, end: 2, quote: '-two\n+TWO', text: 'Keep it lower case' }),
    ])
    const commentId = saved[0].id
    // A line that's only context can take one too; a hunk header can't.
    await t.panel(id, { action: { name: diff.comment!, value: { start: added + 1, end: added + 1, text: 'And this' } } }, REVIEW)
    const header = lines.findIndex((l) => l.startsWith('@@'))
    const refused = t.messages.length
    t.handle({ type: 'extension.panel.action', chatId: id, extension: 'git', panel: REVIEW, action: { name: diff.comment!, value: { start: header, end: header, text: 'No' } } })
    await until(() => t.messages.slice(refused).some((m) => m.type === 'extension.panel' && m.panel === REVIEW))
    expect(JSON.parse(readFileSync(file, 'utf8'))).toHaveLength(2)
    await t.panel(id, { action: { name: 'comment', value: { id: commentId, text: 'Lower case, please' } } }, REVIEW)
    const second = JSON.parse(readFileSync(file, 'utf8'))[1].id
    await t.panel(id, { action: { name: 'uncomment', value: second } }, REVIEW)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual([expect.objectContaining({ id: commentId, text: 'Lower case, please' })])

    // A new core on the same garage, as after a restart or a reload, still has it.
    await t.close()
    const again = await start(() => {}, noGh, { now: 0 }, t.garage)
    const back = await openReview(again, id, dir)
    expect(diffIn(back, 'a.txt')!.comments).toEqual([expect.objectContaining({ id: commentId, text: 'Lower case, please' })])
  })

  it('refuses a comment on a diff that is no longer the one drawn, rather than landing it on other lines', async () => {
    const dir = repo()
    writeFileSync(join(dir, 'a.txt'), 'one\nTWO\n')
    const t = await start()
    const id = t.create('Repo', [dir])
    const opened = await openReview(t, id, dir)
    const stale = { name: 'comment@not-a-drawn-diff', value: { start: 1, end: 1, text: 'Lost' } }
    const seen = t.messages.length
    t.handle({ type: 'extension.panel.action', chatId: id, extension: 'git', panel: REVIEW, action: stale })
    await until(() => t.messages.slice(seen).some((m) => m.type === 'extension.panel' && m.panel === REVIEW))
    expect(existsSync(join(t.garage, 'chats', id, 'review-comments.json'))).toBe(false)
    expect(diffIn(opened, 'a.txt')).toBeDefined()
  })

  it("sends every comment to the space's agent in one message, clears them, and says they went", async () => {
    const dir = repo()
    writeFileSync(join(dir, 'a.txt'), 'one\nTWO\n')
    writeFileSync(join(dir, 'b.txt'), 'bee\nsee\n')
    const t = await start()
    const id = t.create('Repo', [dir])
    const opened = await openReview(t, id, dir)
    for (const [file, line, text] of [['a.txt', '+TWO', 'Lower case'], ['b.txt', '+see', 'Spell it "sea"']] as const) {
      const diff = diffIn(opened, file)!
      const at = diff.text.split('\n').indexOf(line)
      await t.panel(id, { action: { name: diff.comment!, value: { start: at, end: at, text } } }, REVIEW)
    }
    expect(buttonsIn(await t.panel(id, undefined, REVIEW))).toContain('Send 2 comments')
    await t.panel(id, { action: { name: 'send' } }, REVIEW)
    await until(() => t.chat(id).entries.some((e) => e.type === 'user.message'))
    const sent = t.chat(id).entries.filter((e) => e.type === 'user.message')
    expect(sent).toHaveLength(1)
    const text = sent[0]!.type === 'user.message' ? sent[0]!.text : ''
    expect(text).toContain('Please apply all 2 of these review comments')
    expect(text).toContain('1. a.txt, line 2 (uncommitted change):\n```diff\n+TWO\n```\nLower case')
    expect(text).toContain('2. b.txt, line 2 (uncommitted change):\n```diff\n+see\n```\nSpell it "sea"')
    expect(existsSync(join(t.garage, 'chats', id, 'review-comments.json'))).toBe(false)
    expect(readFileSync(join(t.garage, 'chats', id, 'review-sent.jsonl'), 'utf8')).toContain('Spell it')
    await until(() => t.chat(id).status === 'idle')
    const after = await t.panel(id, undefined, REVIEW)
    expect(buttonsIn(after)).not.toContain('Send 2 comments')
    expect(textOf(after).some((x) => /^Sent 2 comments to the agent .*Its reply is in the chat\.$/.test(x))).toBe(true)
  })
})

describe('comments written before the chat has its own worktree', () => {
  it('are still counted, shown and sent once the first message moves the chat there', async () => {
    const dir = repo()
    writeFileSync(join(dir, 'a.txt'), 'one\nTWO\n')
    const t = await start((cwd) => writeFileSync(join(cwd, 'c.txt'), 'agent\n'))
    const id = t.create('Repo', [dir])
    await t.panel(id, { action: { name: 'open', value: { kind: 'worktree', path: dir } } })
    const diff = diffIn(await t.panel(id, undefined, REVIEW), 'a.txt')!
    const at = diff.text.split('\n').indexOf('+TWO')
    await t.panel(id, { action: { name: diff.comment!, value: { start: at, end: at, text: 'Keep it lower case' } } }, REVIEW)
    await t.send(id)
    const own = t.chat(id).worktrees![dir]!.path
    expect(own).not.toBe(dir)
    expect(headerOf(await t.panel(id))?.[0]).toMatchObject({ label: 'Send 1 comment' })
    // The review followed the chat into its worktree, and lists the comment there.
    const review = await t.panel(id, undefined, REVIEW)
    expect(checkoutsIn(review)).toContainEqual(expect.objectContaining({ label: 'Keep it lower case', description: expect.stringContaining('Written in your folder') }))
    const messages = () => t.chat(id).entries.flatMap((e) => (e.type === 'user.message' ? [e.text] : []))
    await t.panel(id, { action: { name: 'send' } }, REVIEW)
    await until(() => messages().length === 2)
    expect(messages()[1]).toContain('Keep it lower case')
    expect(messages()[1]).toContain(`at ${own}. These were written on ${dir}, before this space had its own worktree`)
    expect(existsSync(join(t.garage, 'chats', id, 'review-comments.json'))).toBe(false)
  })
})

describe('settings', () => {
  it('Remove merged worktrees opens with one line on what it deletes and what it never does', () => {
    const setting = createGitExtension().settings!.find((s) => s.key === 'cleanup')!
    const first = setting.description!.split(/(?<=\.) /)[0]!
    expect(first).toMatch(/^Deletes a space’s worktree and its local branch once merged; never one with uncommitted changes\.$/)
  })
})
