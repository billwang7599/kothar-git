import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChatDetail, ExtensionContext, ExtensionHost, ExtensionView, SpaceDetail } from '@kothar/extension-api'
import { createFakeAdapter, type FakeStep } from '@kothar/core/fake'
import { startCore } from '@kothar/core/main'
import type { ClientMessage, CoreMessage, Machine, SessionOptions } from '@kothar/core/shared'
import { sandboxingMachine } from '@kothar/core/test-machine'
import { makeStackRepo } from './fixtures/stack-repo.ts'
import { STACKS } from './stack-view.ts'
import { checkoutFiles, checkoutOverview, type CheckoutReview } from './checkout-review.ts'
import {
  checkoutHead,
  checkoutSection,
  checksOf,
  createGitExtension,
  diffOf,
  filesOf,
  FILES_MAX,
  LIVE_REFRESH_MS,
  noteText,
  parseNumstat,
  PR_TTL_MS,
  repoState,
  REVIEW,
  subagentTitle,
  TITLE_MAX,
  statusLine,
  targetsOf,
  whereText,
  type RepoState,
} from './index.ts'

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function tempDir() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kothar-git-')))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function until(check: () => boolean) {
  for (let i = 0; i < 600 && !check(); i++) await new Promise((r) => setTimeout(r, 5))
  if (!check()) throw new Error('timed out')
}

const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=T', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' })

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
  return { core, garage, handle, create, chat, send, tabs, panel, ghCalls, gitCalls, messages, close: () => kothar.close(true) }
}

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
      return [view.text]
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

  it('shows the folder itself before the first message checks it out', async () => {
    const dir = repo()
    writeFileSync(join(dir, 'a.txt'), 'one\n')
    const t = await start()
    const id = t.create('Repo', [dir])
    const view = await t.panel(id)
    // A card: its name and one status line, no file rows; the card opens its files in the pop-out.
    expect(textOf(view)).toEqual(['Folder', basename(dir), '1 file changed · +0 −1'])
    // Run checks, quiet, then Refresh as an icon, sit on the tab's title line (the stack's header), not at its foot.
    expect((view as Extract<ExtensionView, { type: 'stack' }>).header).toEqual([
      expect.objectContaining({ label: 'Run checks', variant: 'ghost', action: { name: 'checks' } }),
      expect.objectContaining({ label: 'Refresh', icon: 'refresh' }),
    ])
    // The branch is no chip, and the card has no hover text: the branch and the rest are in the pop-out it opens.
    const [section] = sectionsIn(view)
    expect(section!.badges).toBeUndefined()
    expect(section!.hint).toBeUndefined()
  })

  it("lists a checkout's committed and uncommitted changes, opens a file's diff, and notes the turn", async () => {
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
    // The tab is a card a checkout: its name and one plain status line, the whole card opening it in the pop-out.
    // New files have no line counts yet, so new.txt adds to the files, not the lines. No file rows: they're in the pop-out.
    expect(textOf(view)).toEqual(['Folder', basename(dir), '3 files changed · +2 −1'])
    expect(checkoutsIn(view)).toEqual([])
    const [section] = sectionsIn(view)
    expect(section!.hint).toBeUndefined()
    const row = reviewIn(section!)
    expect(row).toMatchObject({ popup: REVIEW, action: { name: 'popout', value: { path: t.chat(id).worktrees![dir]!.path } } })
    // No buttons in the card: the card is the button. Run checks is quiet, on the tab's title line; nothing at its foot.
    expect(buttonsIn(section!)).toEqual([])
    expect(buttonsIn(view)).not.toContain('Pop out')
    const stack = view as Extract<ExtensionView, { type: 'stack' }>
    expect(stack.header?.[0]).toMatchObject({ type: 'button', label: 'Run checks', variant: 'ghost', action: { name: 'checks' } })
    expect(stack.children.some((v) => v.type === 'row' && v.justify === 'end')).toBe(false)
    const refresh = (view as Extract<ExtensionView, { type: 'stack' }>).header!.find((v) => v.type === 'button' && v.label === 'Refresh')
    // Icon-only: its name, Refresh, is its tooltip.
    expect(refresh).toMatchObject({ icon: 'refresh', variant: 'ghost', label: 'Refresh' })
    expect((refresh as { hint?: string } | undefined)?.hint).toBeUndefined()
    // The row opens the pop-out on that checkout, whose file list and diffs are there.
    const tab = await t.panel(id, { action: row!.action! })
    expect(textOf(tab).some((text) => text.startsWith('diff --git'))).toBe(false)
    const popped = await t.panel(id, undefined, REVIEW)
    // The pop-out reviews it as a pull request: Overview lists every file, the uncommitted ones marked so, with tabs for
    // Files and its own commits.
    expect(textOf(popped)).toEqual(expect.arrayContaining(['a.txt', 'b.txt', 'new.txt']))
    expect(viewsIn(popped)).toContainEqual(expect.objectContaining({ type: 'segmented', value: 'overview', action: 'stack-tab' }))
    const tabs = viewsIn(popped).find((v) => v.type === 'segmented') as Extract<ExtensionView, { type: 'segmented' }>
    expect(tabs.options.map((o) => o.label)).toEqual(['Overview', 'Files 3', 'Commits 1'])
    const listed = checkoutsIn(popped).filter((r) => r.key?.includes(':'))
    expect(listed.find((r) => r.label === 'a.txt')!.badges).toContainEqual({ text: 'not committed', tone: 'muted' })
    expect(listed.find((r) => r.label === 'b.txt')!.badges ?? []).not.toContainEqual(expect.objectContaining({ text: 'not committed' }))
    // Files has every diff in one scroll.
    const files = await t.panel(id, { action: { name: 'stack-tab', value: 'files' } }, REVIEW)
    expect(diffIn(files, 'a.txt')!.text).toContain('+2')
    expect(diffIn(files, 'b.txt')!.text).toContain('+see')
    expect(diffIn(files, 'new.txt')!.text).toContain('+fresh')
    // Commits lists its one commit, with that commit's diff.
    const commits = await t.panel(id, { action: { name: 'stack-tab', value: 'commits' } }, REVIEW)
    expect(textOf(commits)).toContain('more')
    expect(textOf(commits).find((text) => text.startsWith('diff --git'))).toContain('+see')
    await t.panel(id, { action: { name: 'open', value: { path: t.chat(id).worktrees![dir]!.path, group: 'committed', file: 'b.txt' } } }, REVIEW)
    const b = await t.panel(id, undefined, REVIEW)
    expect(sectionsIn(b).find((v) => v.key === 'committed:b.txt')).toMatchObject({ open: true, goTo: expect.any(String) })
  })

  it('notes nothing after a turn that changed no files', async () => {
    const t = await start()
    const id = t.create('Repo', [repo()])
    await t.send(id)
    await new Promise((r) => setTimeout(r, 100))
    expect(t.chat(id).entries.some((e) => e.type === 'extension.note')).toBe(false)
  })

  it("shows the branch's pull request and CI when gh has one, and keeps it a while", async () => {
    const clock = { now: 0 }
    const pr = {
      number: 7,
      title: 'Fix it',
      state: 'OPEN',
      url: 'https://github.com/o/r/pull/7',
      statusCheckRollup: [{ conclusion: 'SUCCESS' }, { status: 'IN_PROGRESS' }],
    }
    const t = await start(() => {}, () => ({ code: 0, stdout: JSON.stringify(pr), stderr: '' }), clock)
    const id = t.create('Repo', [repo()])
    const view = await t.panel(id)
    // The pull request is a line of words under the status, not chips. In the tab it's plain text, since the whole card
    // is a button; the pop-out has it as a link.
    expect(sectionsIn(view)[0]!.children).toContainEqual({ type: 'text', text: 'Pull request #7 · open · checks running', tone: 'muted', small: true })
    expect(viewsIn(await t.panel(id, undefined, REVIEW))).toContainEqual({ type: 'link', text: 'Pull request #7 · open · checks running', url: 'https://github.com/o/r/pull/7' })
    expect(sectionsIn(view)[0]!.badges).toBeUndefined()
    expect(t.ghCalls).toEqual([['pr', 'view', 'main', '--json', 'number,title,state,url,statusCheckRollup']])
    await t.panel(id)
    expect(t.ghCalls).toHaveLength(1)
    clock.now += PR_TTL_MS
    await t.panel(id)
    expect(t.ghCalls).toHaveLength(2)
    await t.panel(id, { action: { name: 'refresh' } })
    expect(t.ghCalls).toHaveLength(3)
  })

  it('shows no pull request, and no error, without gh', async () => {
    const t = await start()
    const id = t.create('Repo', [repo()])
    const view = await t.panel(id)
    expect(textOf(view)).toEqual(['Folder', expect.any(String), 'No changes'])
    // A clean checkout is a card like any other; the pop-out says nothing has changed.
    const clean = sectionsIn(view)[0]!
    expect(reviewIn(clean)).toMatchObject({ popup: REVIEW, action: { name: 'popout' } })
    expect(clean.children.some((v) => v.type === 'link')).toBe(false)
  })
})

describe('the Git tab, polished', () => {
  it('opens a diff in the pop-out without reading the repo again for the tab, and closes a file that left its group', async () => {
    const dir = repo()
    const t = await start()
    const id = t.create('Repo', [dir])
    writeFileSync(join(dir, 'a.txt'), 'one\nTWO\n')
    await t.panel(id)
    const before = t.gitCalls.length
    const review = { name: 'review', value: { path: dir, group: 'uncommitted', file: 'a.txt' } }
    const tab = await t.panel(id, { action: review })
    // The tab draws again from the state it already showed, and reads no diff.
    expect(t.gitCalls.slice(before).map((args) => args[2])).not.toContain('diff')
    expect(t.gitCalls.slice(before).map((args) => args[2])).not.toContain('status')
    expect(textOf(tab).some((text) => text.startsWith('diff --git'))).toBe(false)
    expect(textOf(await t.panel(id, undefined, REVIEW)).find((text) => text.startsWith('diff --git'))).toContain('+TWO')
    // The agent commits the file: it leaves Uncommitted, and the pop-out shows no diff rather than a stale one.
    sh(dir, 'commit', '-q', '-am', 'two')
    await t.panel(id, { action: { name: 'refresh' } })
    const after = await t.panel(id, undefined, REVIEW)
    expect(textOf(after).some((text) => text.startsWith('diff --git'))).toBe(false)
    expect(textOf(after).some((text) => text.startsWith('Nothing has changed'))).toBe(true)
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
    expect(textOf(stackOf(checkoutHead(await repoState(run, { folder: gone, path: gone }))))[0]).toBe('gone')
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
    expect(statusLine(state)).toMatch(/^2 files/)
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
    // The status line says so plainly, and the line under it names the commit.
    const view = stackOf(checkoutHead(state))
    expect(textOf(view)).toContain('No changes · no branch')
    expect(textOf(view).some((text) => text.startsWith(`No branch, at ${sha}`))).toBe(true)
    expect(textOf(view)).not.toContain('HEAD')
  })

  it('lists at most FILES_MAX files a group, and says how many more', () => {
    const files = Array.from({ length: FILES_MAX + 5 }, (_, i) => ({ path: `out/${i}.js`, untracked: true }))
    const state: RepoState = { target: { folder: '/r', path: '/r' }, branch: 'main', committed: [], uncommitted: files }
    const view = stackOf(checkoutOverview(reviewOf(state)))
    expect(textOf(view).filter((text) => text.startsWith('out/'))).toHaveLength(FILES_MAX)
    expect(textOf(view)).toContain('and 5 more files')
  })

  it("shows a diff git couldn't read as an error, not as a diff", () => {
    const state: RepoState = {
      target: { folder: '/r', path: '/r' },
      branch: 'main',
      committed: [],
      uncommitted: [{ path: 'a.txt', added: 1, removed: 0 }],
    }
    const view = stackOf(checkoutFiles(reviewOf(state, { tab: 'files', diffs: { error: 'x' } })))
    const find = (v: ExtensionView): ExtensionView[] =>
      'children' in v && Array.isArray(v.children) ? v.children.flatMap(find) : [v]
    expect(find(view)).toContainEqual({ type: 'text', text: 'Couldn’t read the changes: x', tone: 'error', small: true })
    expect(find(view).some((v) => v.type === 'code')).toBe(false)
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
  it('the tab and its pop-out draw from one read of the repo', async () => {
    const dir = repo()
    const t = await start()
    const id = t.create('Repo', [dir])
    writeFileSync(join(dir, 'a.txt'), 'one\nTWO\n')
    const reads = () => t.gitCalls.filter((args) => args[2] === 'ls-files').length
    await t.panel(id)
    expect(reads()).toBe(1)
    await t.panel(id, undefined, REVIEW)
    const review = await t.panel(id, { action: { name: 'stack-tab', value: 'files' } }, REVIEW)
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
    // A subagent's block says first whether it waits for you.
    const review = checkoutSection({ target: targetsOf(host, 's1')[2]!, branch: 'b', committed: [{ path: 'x.ts', added: 1, removed: 0 }], uncommitted: [] })
    expect(review.badges?.[0]).toMatchObject({ text: 'waiting for your review', tone: 'accent' })
    expect(review).toMatchObject({ action: { name: 'popout' }, popup: REVIEW })
    // No hover paragraph over the card: its title and mark say it, and the pop-out has the rest.
    expect(review.hint).toBeUndefined()
    expect(viewsIn(review).some((v) => v.type === 'button' || v.type === 'link' || v.type === 'list')).toBe(false)
  })

  it('titles a subagent’s card by its given name, with no hint, and a cut name with the whole name as its hint', () => {
    const path = repo()
    const cardFor = (name: string) => {
      const detail = { id: 's1', name: 'App', folders: [{ path: '/repo', git: true }], checkouts: [], workerCheckouts: [{ folder: '/repo', path, branch: 'b', from: 'main', worker: 'w1', name, state: 'review' }] } as SpaceDetail
      const [target] = targetsOf({ space: () => detail } as unknown as ExtensionHost, 's1').filter((t) => t.path === path)
      return checkoutSection({ target: target!, branch: 'b', committed: [{ path: 'x.ts', added: 1, removed: 0 }], uncommitted: [] })
    }
    const named = cardFor('Name: COREDEAD. Goal: the first step of the deslop effort, removing dead code from the core.')
    expect(named.title).toBe('COREDEAD')
    expect(named.hint).toBeUndefined()
    const long = 'Look through the settings pages and find every place where a label wraps badly'
    const cut = cardFor(long)
    expect(cut.title).toBe('Look through the settings pages and find every…')
    expect(cut.hint).toBe(long)
    expect(cardFor('Fix the cart').hint).toBeUndefined()
  })

  it('names a subagent by the name its task gave it, else by its name cut at a word', () => {
    const title = (name: string) => subagentTitle(name).title
    expect(title('Name: COREDEAD. Goal: the first step of the deslop effort')).toBe('COREDEAD')
    expect(title('Name: WORKTREENAME. Goal: three small fixes')).toBe('WORKTREENAME')
    expect(title('bill wang. You are MEMSPLIT2. Never merge anything.')).toBe('MEMSPLIT2')
    expect(title('HOVER2: follow-up to QUIETHOVER (chat 7d81276e; read…')).toBe('HOVER2')
    // A word in capitals inside a sentence isn't a name, and neither is a "Name:" with no name before its stop.
    expect(title('Fix the CSS: buttons')).toBe('Fix the CSS: buttons')
    expect(title('Name: the cart fix, please')).toBe('Name: the cart fix, please')
    expect(title('Fix the cart')).toBe('Fix the cart')
    expect(title('ok bill wang  here is\nthe plan for importing')).toBe('ok bill wang here is the plan for importing')
    expect(subagentTitle('Fix the cart').truncated).toBe(false)
    // Long: cut after a whole word, never mid-word, with no stray punctuation before the ellipsis.
    const long = subagentTitle('Design exploration for the website directions, with four options and a write-up')
    expect(long).toEqual({ title: 'Design exploration for the website directions…', truncated: true })
    expect(long.title.length).toBeLessThanOrEqual(TITLE_MAX + 1)
    // One word too long for a line is cut rather than dropped.
    expect(subagentTitle('x'.repeat(80)).title).toBe(`${'x'.repeat(TITLE_MAX)}…`)
  })

  it('never says No changes beside an open pull request or commits ahead of the base', () => {
    const target = { folder: '/r', path: '/r' }
    const none = { committed: [], uncommitted: [] }
    const pr = { number: 977, title: 'T', state: 'OPEN', url: 'https://github.com/o/r/pull/977' }
    // Commits ahead, though none counted as its own since its start: how many, and its pull request below.
    const ahead = checkoutSection({ target, branch: 'b', base: 'origin/main', aheadOfBase: 3, ...none, pr })
    expect(textOf(ahead)).toEqual(['r', '3 commits ahead of main', 'Pull request #977 · open'])
    expect(statusLine({ target, branch: 'b', base: 'main', aheadOfBase: 1, ...none })).toBe('1 commit ahead of main')
    // Nothing ahead but a pull request: only the pull request's line.
    expect(textOf(checkoutSection({ target, branch: 'b', ...none, pr }))).toEqual(['r', 'Pull request #977 · open'])
    // Nothing at all: No changes, as before.
    expect(textOf(checkoutSection({ target, branch: 'b', ...none }))).toEqual(['r', 'No changes'])
    // The pop-out's head says the same.
    const head = viewsIn(stackOf(checkoutHead({ target, branch: 'b', base: 'main', aheadOfBase: 3, ...none, pr })))
    expect(head.some((v) => v.type === 'text' && v.text === '3 commits ahead of main')).toBe(true)
    expect(head.some((v) => v.type === 'text' && v.text.includes('No changes'))).toBe(false)
  })

  it('shows an open or just-merged pull request, and no line for a closed one', () => {
    const target = { folder: '/r', path: '/r' }
    const files = { committed: [{ path: 'x.ts', added: 1, removed: 0 }], uncommitted: [] }
    const pr = (state: string) => ({ number: 657, title: 'T', state, url: 'https://github.com/o/r/pull/657', checks: 'passing' as const })
    const tabLines = (state: string) => textOf(checkoutSection({ target, branch: 'b', ...files, pr: pr(state) }))
    const popLines = (state: string) => viewsIn(stackOf(checkoutHead({ target, branch: 'b', ...files, pr: pr(state) })))
    expect(tabLines('OPEN')).toContain('Pull request #657 · open · checks passing')
    expect(tabLines('DRAFT')).toContain('Pull request #657 · draft · checks passing')
    expect(tabLines('MERGED')).toContain('Pull request #657 · merged · checks passing')
    expect(tabLines('CLOSED').some((t) => t.includes('#657'))).toBe(false)
    expect(popLines('OPEN').some((v) => v.type === 'link')).toBe(true)
    expect(popLines('CLOSED').some((v) => v.type === 'link' || (v.type === 'text' && v.text.includes('#657')))).toBe(false)
  })
})

describe('folders that are not repos', () => {
  const spaceOf = (detail: Partial<SpaceDetail>) => {
    const host = { space: () => ({ id: 's1', name: 'App', folders: [], checkouts: [], ...detail }) } as unknown as ExtensionHost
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
// List rows anywhere in a view: the tab's and pop-out's file rows.
const checkoutsIn = (view: ExtensionView) => viewsIn(view).flatMap((v) => (v.type === 'list' ? v.items : []))
// The tab's blocks, one a checkout.
const sectionsIn = (view: ExtensionView) => viewsIn(view).filter((v): v is Extract<ExtensionView, { type: 'section' }> => v.type === 'section')
// A card's status line, and the card itself as what opens the pop-out (its action and popup).
const statusIn = (section: Extract<ExtensionView, { type: 'section' }>) => section.children.find((v) => v.type === 'text') as Extract<ExtensionView, { type: 'text' }>
const reviewIn = (section: Extract<ExtensionView, { type: 'section' }>) => (section.action ? section : undefined)
// The first diff in a view, or the one of a file (its key ends in the file's path).
const diffIn = (view: ExtensionView, file?: string) =>
  viewsIn(view).find((v) => v.type === 'diff' && (file === undefined || v.key.endsWith(`\n${file}`))) as Extract<ExtensionView, { type: 'diff' }> | undefined
// A checkout's review drawn from its state alone, as the pop-out draws it.
const reviewOf = (state: RepoState, more: Partial<CheckoutReview> = {}): CheckoutReview => ({
  path: state.target.path,
  tab: 'overview',
  rows: filesOf(state),
  more: Math.max(0, state.uncommitted.length - FILES_MAX) + Math.max(0, state.committed.length - FILES_MAX),
  commits: [],
  moreCommits: 0,
  summary: '',
  checks: [],
  problems: new Map(),
  stale: false,
  comments: [],
  diffs: undefined,
  folds: new Map(),
  onDisk: () => false,
  empty: { type: 'empty', text: 'No changes' },
  ...more,
})
// The pop-out's Files tab, for the checkout it reviews.
const stackOf = (views: ExtensionView[]): ExtensionView => ({ type: 'stack', children: views })
const buttonsIn = (view: ExtensionView) => viewsIn(view).flatMap((v) => (v.type === 'button' ? [v.label] : []))

describe('review comments', () => {
  it('adds, edits and deletes comments on diff lines, kept in a file that outlives the core', async () => {
    const dir = repo()
    writeFileSync(join(dir, 'a.txt'), 'one\nTWO\nthree\n')
    const t = await start()
    const id = t.create('Repo', [dir])
    await t.panel(id)
    const opened = await t.panel(id, { action: { name: 'open', value: { path: dir, group: 'uncommitted', file: 'a.txt' } } }, REVIEW)
    const diff = diffIn(opened)!
    expect(diff).toMatchObject({ comment: 'comment@uncommitted:a.txt', remove: 'uncomment', comments: [] })
    const lines = diff.text.split('\n')
    const added = lines.indexOf('+TWO')
    // Two lines: the removed "two" and the added "TWO".
    await t.panel(id, { action: { name: diff.comment!, value: { start: added - 1, end: added, text: 'Keep it lower case' } } }, REVIEW)
    const commented = await t.panel(id, undefined, REVIEW)
    expect(diffIn(commented)!.comments).toEqual([{ id: expect.any(String), text: 'Keep it lower case', start: added - 1, end: added }])
    expect(textOf(commented)).toEqual(expect.arrayContaining(['Send 1 comment', '1 comment']))
    const file = join(t.garage, 'chats', id, 'review-comments.json')
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    expect(saved).toEqual([
      expect.objectContaining({ path: dir, group: 'uncommitted', file: 'a.txt', side: 'new', start: 2, end: 2, quote: '-two\n+TWO', text: 'Keep it lower case' }),
    ])
    const commentId = saved[0].id
    // A line that's only context can take one too; a hunk header can't.
    await t.panel(id, { action: { name: diff.comment!, value: { start: added + 1, end: added + 1, text: 'And this' } } }, REVIEW)
    const header = lines.findIndex((l) => l.startsWith('@@'))
    await t.panel(id, { action: { name: diff.comment!, value: { start: header, end: header, text: 'No' } } }, REVIEW)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toHaveLength(2)
    await t.panel(id, { action: { name: 'comment', value: { id: commentId, text: 'Lower case, please' } } }, REVIEW)
    const second = JSON.parse(readFileSync(file, 'utf8'))[1].id
    await t.panel(id, { action: { name: 'uncomment', value: second } }, REVIEW)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual([expect.objectContaining({ id: commentId, text: 'Lower case, please' })])

    // A new core on the same garage, as after a restart or a reload, still has it.
    await t.close()
    const again = await start(() => {}, noGh, { now: 0 }, t.garage)
    await again.panel(id)
    const back = await again.panel(id, { action: { name: 'open', value: { path: dir, group: 'uncommitted', file: 'a.txt' } } }, REVIEW)
    expect(diffIn(back)!.comments).toEqual([expect.objectContaining({ id: commentId, text: 'Lower case, please' })])
  })

  it("sends every comment to the space's agent in one message, then clears them", async () => {
    const dir = repo()
    writeFileSync(join(dir, 'a.txt'), 'one\nTWO\n')
    writeFileSync(join(dir, 'b.txt'), 'bee\nsee\n')
    const t = await start()
    const id = t.create('Repo', [dir])
    await t.panel(id)
    for (const [file, line, text] of [['a.txt', '+TWO', 'Lower case'], ['b.txt', '+see', 'Spell it "sea"']] as const) {
      const opened = await t.panel(id, { action: { name: 'open', value: { path: dir, group: 'uncommitted', file } } }, REVIEW)
      const diff = diffIn(opened, file)!
      const at = diff.text.split('\n').indexOf(line)
      await t.panel(id, { action: { name: diff.comment!, value: { start: at, end: at, text } } }, REVIEW)
    }
    // With comments to send, Send is the tab's one primary button, alone at its foot after the cards; Run checks stays
    // on the title line.
    const withComments = (await t.panel(id)) as Extract<ExtensionView, { type: 'stack' }>
    expect(buttonsIn(withComments)).toContain('Send 2 comments')
    expect(viewsIn(withComments.children.at(-1)!).flatMap((v) => (v.type === 'button' ? [[v.label, v.variant]] : []))).toEqual([
      ['Send 2 comments', 'primary'],
    ])
    expect(withComments.header?.map((v) => v.label)).toEqual(['Run checks', 'Refresh'])
    await t.panel(id, { action: { name: 'send' } })
    await until(() => t.chat(id).entries.some((e) => e.type === 'user.message'))
    const sent = t.chat(id).entries.filter((e) => e.type === 'user.message')
    expect(sent).toHaveLength(1)
    const text = sent[0]!.type === 'user.message' ? sent[0]!.text : ''
    expect(text).toContain('Please apply all 2 of these review comments')
    expect(text).toContain(`${basename(dir)} on branch main, at ${dir}.`)
    expect(text).toContain('1. a.txt, line 2 (uncommitted change):\n```diff\n+TWO\n```\nLower case')
    expect(text).toContain('2. b.txt, line 2 (uncommitted change):\n```diff\n+see\n```\nSpell it "sea"')
    expect(existsSync(join(t.garage, 'chats', id, 'review-comments.json'))).toBe(false)
    expect(readFileSync(join(t.garage, 'chats', id, 'review-sent.jsonl'), 'utf8')).toContain('Spell it')
    await until(() => t.chat(id).status === 'idle')
    expect(buttonsIn(await t.panel(id))).not.toContain('Send 2 comments')
  })

  it('opens on the checkout’s Overview, and a file picked opens Files scrolled to it', async () => {
    const dir = repo()
    writeFileSync(join(dir, 'a.txt'), 'one\nTWO\n')
    writeFileSync(join(dir, 'b.txt'), 'bee\nsee\n')
    const t = await start()
    const id = t.create('Repo', [dir])
    const first = await t.panel(id, undefined, REVIEW)
    expect(first.type).toBe('split')
    expect(viewsIn(first)).toContainEqual(expect.objectContaining({ type: 'segmented', value: 'overview' }))
    expect(diffIn(first)).toBeUndefined()
    // A file of Overview: Files, scrolled to it and open.
    const picked = await t.panel(id, { action: { name: 'stack-goto', value: 'uncommitted:b.txt' } }, REVIEW)
    expect(viewsIn(picked)).toContainEqual(expect.objectContaining({ type: 'segmented', value: 'files' }))
    expect(sectionsIn(picked).find((v) => v.key === 'uncommitted:b.txt')).toMatchObject({ open: true, goTo: expect.any(String) })
    expect(diffIn(picked, 'b.txt')!.text).toContain('+see')
    // Its card in the tab opens it again on the tab it was on.
    await t.panel(id, { action: { name: 'popout', value: { path: dir } } })
    expect(viewsIn(await t.panel(id, undefined, REVIEW))).toContainEqual(expect.objectContaining({ type: 'segmented', value: 'files' }))
  })
})

describe('the tab as a menu of checkouts', () => {
  it('shows one card a checkout, and a card opens the pop-out on that checkout, keeping its file if it shows one', async () => {
    const one = repo()
    const two = repo()
    writeFileSync(join(one, 'a.txt'), 'one\nONE\n')
    writeFileSync(join(two, 'a.txt'), 'one\nTWO\n')
    writeFileSync(join(two, 'z.txt'), 'zed\n')
    const t = await start()
    const id = t.create('Repos', [one, two])
    const tab = await t.panel(id)
    // Each checkout is a section of its own, in a stack with a loose gap, so the blocks read apart.
    expect(tab).toMatchObject({ type: 'stack', gap: 'loose' })
    const sections = sectionsIn(tab)
    expect(sections.map((s) => [s.title, statusIn(s).text])).toEqual([
      [basename(one), '1 file changed · +1 −1'],
      [basename(two), '2 files changed · +1 −1'],
    ])
    const rows = sections.map((s) => reviewIn(s)!)
    expect(rows.every((r) => r.popup === REVIEW)).toBe(true)
    // A card opens the pop-out's review of its checkout; the side lists every checkout, that one picked.
    const heading = (view: ExtensionView) => (viewsIn(view).find((v) => v.type === 'heading') as { text: string }).text
    await t.panel(id, { action: rows[1]!.action! })
    let view = await t.panel(id, undefined, REVIEW)
    expect(heading(view)).toBe(basename(two))
    expect(checkoutsIn(view).filter((r) => r.action?.name === 'checkout').map((r) => [r.label, !!r.selected])).toEqual([
      [basename(one), false],
      [basename(two), true],
    ])
    view = await t.panel(id, { action: { name: 'stack-tab', value: 'files' } }, REVIEW)
    expect(diffIn(view, 'z.txt')!.text).toContain('+zed')
    await t.panel(id, { action: rows[0]!.action! })
    view = await t.panel(id, { action: { name: 'stack-tab', value: 'files' } }, REVIEW)
    expect(heading(view)).toBe(basename(one))
    expect(diffIn(view)!.text).toContain('+ONE')
    // Its side row picks another checkout.
    view = await t.panel(id, { action: { name: 'checkout', value: two } }, REVIEW)
    expect(heading(view)).toBe(basename(two))
  })
})

describe('branches as stacks in the tab', () => {
  it('lists the repo’s branches under the folder’s card: a stack as one card, newest on top', async () => {
    const dir = makeStackRepo(tempDir(), { stack: 4, singles: 1, localOnly: 1 })
    const t = await start()
    const id = t.create('Repo', [dir])
    const view = await t.panel(id)
    expect(textOf(view)).toEqual([
      'Folder',
      basename(dir),
      'No changes',
      'Branches',
      'Single change 1',
      '1 commit ahead of main',
      'Stack step 4: change part 4',
      '4 branches',
      'Only on this Mac',
      '1 branch never pushed',
    ])
  })
})

describe('the stack pop-out', () => {
  it('opens a stack from its card on the whole stack: every branch top first with its size and status, the long middle folded in the side list', async () => {
    const dir = makeStackRepo(tempDir(), { stack: 9, checkout: 'ux/stack-5' })
    const t = await start()
    const id = t.create('Repo', [dir])
    const tab = await t.panel(id)
    const card = sectionsIn(tab).find((s) => s.title === 'Stack step 9: change part 9')!
    expect(card).toMatchObject({ popup: STACKS, action: { name: 'stack', value: { repo: dir, group: 'stack:ux/stack-1' } } })
    expect(card.badges).toEqual([expect.objectContaining({ text: 'you’re here' })])
    await t.panel(id, { action: card.action! })
    const popped = (await t.panel(id, undefined, STACKS)) as Extract<ExtensionView, { type: 'split' }>
    expect(textOf(popped.side)[0]).toBe('Stack · 9 branches')
    const rows = (view: ExtensionView) => viewsIn(view).flatMap((v) => (v.type === 'list' ? v.items : []))
    // Whole stack leads and is chosen; the side folds its middle, as no branch is picked.
    expect(rows(popped.side).map((r) => r.label)).toEqual(['Whole stack', 'Stack step 9: change part 9', 'Stack step 8: change part 8', 'Stack step 7: change part 7', '5 more branches', 'Stack step 1: change part 1'])
    expect(rows(popped.side)[0]!.selected).toBe(true)
    expect(popped.open).toBe(false)
    // The whole stack, top first: each branch's place, size and status, and where the space's folder is.
    const overview = rows(popped.main)
    expect(overview).toHaveLength(9)
    expect(overview[0]).toMatchObject({ label: 'Stack step 9: change part 9', description: '9 of 9 · 1 file · +1 −0 · 1 commit', badges: [{ text: 'Ready', tone: 'success' }] })
    expect(overview[4]!.badges!.map((b) => b.text)).toEqual(['Ready', 'you’re here'])
    expect(textOf(popped.main)).toEqual(expect.arrayContaining(['Builds on main, bottom first · 9 ready']))
    // A row opens its branch: its Overview, with where it stands and its files.
    const five = (await t.panel(id, { action: overview[4]!.action! }, STACKS)) as Extract<ExtensionView, { type: 'split' }>
    expect(five.open).toBe(true)
    expect(rows(five.side).find((r) => r.selected)).toMatchObject({ label: 'Stack step 5: change part 5', description: 'ux/stack-5' })
    expect(textOf(five.main)).toEqual(
      expect.arrayContaining(['Stack step 5: change part 5', 'Ready', '1 file · +1 −0 · 1 commit', 'ux/stack-5', '1 commit ahead of ux/stack-4 · pushed, same as origin · checked out here', 'Files changed', '0 of 1 read', 'stack/part-5.txt']),
    )
    expect(viewsIn(five.main)).toContainEqual(expect.objectContaining({ type: 'segmented', value: 'overview', options: [expect.objectContaining({ label: 'Overview' }), expect.objectContaining({ label: 'Files 1' }), expect.objectContaining({ label: 'Commits 1' })] }))
    // Whole stack again, then the folded middle opens.
    await t.panel(id, { action: rows(five.side)[0]!.action! }, STACKS)
    const top = (await t.panel(id, { action: { name: 'stack-more' } }, STACKS)) as Extract<ExtensionView, { type: 'split' }>
    expect(rows(top.side)).toHaveLength(10)
  })

  it('reviews a branch: a summary from its commits, its files’ diffs in one scroll with read ticks and Collapse all, and each commit’s own diff', async () => {
    const dir = repo()
    sh(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    sh(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
    sh(dir, 'switch', '-q', '-c', 'cart/savings')
    writeFileSync(join(dir, 'a.txt'), 'one\ntwo\nsaved\n')
    sh(dir, 'commit', '-q', '-am', 'Cart: show the savings line', '-m', 'Adds a “You saved” line under the total.\nShoppers asked for it.', '-m', 'Second paragraph stays out.')
    writeFileSync(join(dir, 'c.txt'), 'see\n')
    writeFileSync(join(dir, 'package-lock.json'), '{}\n')
    sh(dir, 'add', '.')
    sh(dir, 'commit', '-q', '-m', 'Cart: tests for the savings line')
    sh(dir, 'switch', '-q', 'main')
    const t = await start()
    const id = t.create('Repo', [dir])
    // Never pushed, it's on the Only on this Mac card.
    await t.panel(id, { action: { name: 'stack', value: { repo: dir, group: 'local' } } })
    const overview = (await t.panel(id, undefined, STACKS)) as Extract<ExtensionView, { type: 'split' }>
    // A card that isn't a stack has no Whole stack: it opens on its branch, list first in a narrow pop-out.
    expect(overview.open).toBe(false)
    expect(textOf(overview.main)).toEqual(
      expect.arrayContaining(['Cart: tests for the savings line', 'Not pushed', '3 files · +3 −0 · 2 commits', 'Adds a “You saved” line under the total. Shoppers asked for it.', '0 of 3 read']),
    )
    expect(textOf(overview.main)).not.toContain('Second paragraph stays out.')
    // A file in Overview opens Files scrolled to it.
    const fileRows = viewsIn(overview.main).flatMap((v) => (v.type === 'list' && v.label === 'Files changed' ? v.items : []))
    expect(fileRows.map((r) => r.label)).toEqual(['a.txt', 'c.txt', 'package-lock.json'])
    const files = await t.panel(id, { action: fileRows[1]!.action! }, STACKS)
    const sections = () => sectionsIn(files)
    expect(sections().map((s) => [s.title, s.open, s.goTo !== undefined])).toEqual([
      ['a.txt', true, false],
      ['c.txt', true, true],
      // A lock file starts folded.
      ['package-lock.json', false, false],
    ])
    expect(viewsIn(sections()[0]!).find((v) => v.type === 'diff')).toMatchObject({ text: expect.stringContaining('+saved') })
    // Ticking a file read folds it and counts it; the tick is kept for the branch.
    const tick = sections()[0]!.buttons![0] as Extract<ExtensionView, { type: 'button' }>
    expect(tick).toMatchObject({ icon: 'check', pressed: false, label: 'Mark as read' })
    const ticked = await t.panel(id, { action: tick.action }, STACKS)
    expect(sectionsIn(ticked)[0]).toMatchObject({ title: 'a.txt', open: false, buttons: [expect.objectContaining({ pressed: true })] })
    expect(textOf(ticked)).toContain('1 of 3 read')
    expect(JSON.parse(readFileSync(join(t.garage, 'chats', id, 'branch-viewed.json'), 'utf8'))).toEqual({ [`${dir}\ncart/savings\na.txt`]: expect.any(String) })
    // Collapse all folds every file; Expand all opens them again.
    const foldAll = () => viewsIn(ticked).find((v) => v.type === 'button' && v.action.name === 'stack-fold-all') as Extract<ExtensionView, { type: 'button' }>
    expect(foldAll().label).toBe('Collapse all')
    const collapsed = await t.panel(id, { action: foldAll().action }, STACKS)
    expect(sectionsIn(collapsed).map((s) => s.open)).toEqual([false, false, false])
    const again = viewsIn(collapsed).find((v) => v.type === 'button' && v.action.name === 'stack-fold-all') as Extract<ExtensionView, { type: 'button' }>
    expect(again.label).toBe('Expand all')
    expect(sectionsIn(await t.panel(id, { action: again.action }, STACKS)).map((s) => s.open)).toEqual([true, true, true])
    // Commits: newest first, the newest's own diff shown; picking the other shows only its change.
    const commits = await t.panel(id, { action: { name: 'stack-tab', value: 'commits' } }, STACKS)
    const list = viewsIn(commits).find((v) => v.type === 'list' && v.label === 'Commits') as Extract<ExtensionView, { type: 'list' }>
    expect(list.items.map((i) => [i.label, i.selected])).toEqual([
      ['Cart: tests for the savings line', true],
      ['Cart: show the savings line', false],
    ])
    expect(diffIn(commits)!.text).toContain('+see')
    // Each file the commit touched is a titled block of its own.
    expect(sectionsIn(commits).map((s) => s.title)).toEqual(['c.txt', 'package-lock.json'])
    const first = await t.panel(id, { action: list.items[1]!.action! }, STACKS)
    expect(diffIn(first)!.text).toContain('+saved')
    expect(diffIn(first)!.text).not.toContain('+see')
  })

  it('says a branch clashes with the one it builds on, from git alone', async () => {
    const dir = repo()
    sh(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    sh(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
    sh(dir, 'switch', '-q', '-c', 'fix/a')
    writeFileSync(join(dir, 'a.txt'), 'ONE\ntwo\n')
    sh(dir, 'commit', '-q', '-am', 'Shout one')
    sh(dir, 'update-ref', 'refs/remotes/origin/fix/a', 'HEAD')
    sh(dir, 'switch', '-q', 'main')
    writeFileSync(join(dir, 'a.txt'), 'uno\ntwo\n')
    sh(dir, 'commit', '-q', '-am', 'Spanish one')
    sh(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    const t = await start()
    const id = t.create('Repo', [dir])
    await t.panel(id, { action: { name: 'stack', value: { repo: dir, group: 'branch:fix/a' } } })
    const view = await t.panel(id, undefined, STACKS)
    expect(viewsIn(view)).toContainEqual({ type: 'badge', text: 'Clashes', tone: 'error' })
    expect(textOf(view)).toContain('Its changes clash with main’s, so it needs updating first')
  })

  it('Try it switches the space’s folder to the branch, and the tab and pop-out follow; Delete removes a merged one', async () => {
    const dir = makeStackRepo(tempDir(), { stack: 2, merged: 1 })
    const t = await start()
    const id = t.create('Repo', [dir])
    await t.panel(id, { action: { name: 'stack', value: { repo: dir, group: 'stack:ux/stack-1' } } })
    const before = await t.panel(id, { action: { name: 'stack-branch', value: 'ux/stack-1' } }, STACKS)
    expect(viewsIn(before)).toContainEqual(expect.objectContaining({ type: 'button', label: 'Try it' }))
    const after = await t.panel(id, { action: { name: 'stack-try', value: 'ux/stack-1' } }, STACKS)
    expect(sh(dir, 'branch', '--show-current').trim()).toBe('ux/stack-1')
    expect(viewsIn(after)).toContainEqual(expect.objectContaining({ type: 'button', label: 'You’re here', disabled: true }))
    expect(sectionsIn(await t.panel(id)).find((s) => s.title.startsWith('Stack step 2'))!.badges).toEqual([expect.objectContaining({ text: 'you’re here' })])
    await t.panel(id, { action: { name: 'stack', value: { repo: dir, group: 'merged' } } })
    await t.panel(id, { action: { name: 'stack-delete', value: 'done/merged-1' } }, STACKS)
    expect(sh(dir, 'branch', '--list', 'done/merged-1')).toBe('')
  })

  it('adds GitHub’s pull request titles, numbers and checks when gh answers, after drawing from git', async () => {
    const dir = makeStackRepo(tempDir(), { stack: 2 })
    const list = JSON.stringify([
      { number: 41, title: 'Cart: totals', headRefName: 'ux/stack-1', url: 'https://x/41', statusCheckRollup: [{ conclusion: 'SUCCESS' }] },
      { number: 42, title: 'Cart: refunds', headRefName: 'ux/stack-2', url: 'https://x/42', statusCheckRollup: [{ conclusion: 'FAILURE' }] },
    ])
    const t = await start(undefined, (args) => (args[1] === 'list' ? { code: 0, stdout: list, stderr: '' } : { code: 1, stdout: '', stderr: 'no pull requests found' }))
    const id = t.create('Repo', [dir])
    // The tab draws from git without waiting for gh (gh-extras.test.ts), then again with gh's words.
    await t.panel(id)
    await until(() => t.ghCalls.some((c) => c[1] === 'list'))
    await until(() => t.messages.some((m) => m.type === 'extension.panel' && m.panel === 'changes' && JSON.stringify(m.view).includes('Cart: refunds')))
    const tab = await t.panel(id)
    const card = sectionsIn(tab).find((s) => s.title === 'Cart: refunds')!
    expect(card.badges).toEqual([expect.objectContaining({ text: '1 needs a look', tone: 'error' })])
    await t.panel(id, { action: card.action! })
    const popped = (await t.panel(id, undefined, STACKS)) as Extract<ExtensionView, { type: 'split' }>
    const rows = viewsIn(popped.side).flatMap((v) => (v.type === 'list' ? v.items : []))
    expect(rows.slice(1).map((r) => [r.label, r.badges?.map((b) => b.text)])).toEqual([
      ['Cart: refunds', ['#42']],
      ['Cart: totals', ['#41']],
    ])
    // The whole stack says which needs a look; the branch has its pull request's line.
    expect(viewsIn(popped.main).flatMap((v) => (v.type === 'list' ? v.items : [])).map((r) => r.badges?.map((b) => b.text))).toEqual([
      ['Checks failing', '#42'],
      ['Ready', '#41'],
    ])
    const branch = await t.panel(id, { action: rows[1]!.action! }, STACKS)
    expect(viewsIn(branch)).toContainEqual({ type: 'link', text: 'Pull request #42 · checks failing', url: 'https://x/42' })
    expect(viewsIn(branch)).toContainEqual({ type: 'badge', text: 'Checks failing', tone: 'error' })
    expect(t.ghCalls.filter((c) => c[1] === 'list')).toHaveLength(1)
  })

  it('says so when the stack’s branches are gone', async () => {
    const dir = makeStackRepo(tempDir(), { stack: 2 })
    const t = await start()
    const id = t.create('Repo', [dir])
    await t.panel(id, { action: { name: 'stack', value: { repo: dir, group: 'stack:ux/stack-1' } } })
    sh(dir, 'branch', '-D', 'ux/stack-1', 'ux/stack-2')
    sh(dir, 'update-ref', '-d', 'refs/remotes/origin/ux/stack-1')
    sh(dir, 'update-ref', '-d', 'refs/remotes/origin/ux/stack-2')
    expect(await t.panel(id, { action: { name: 'refresh' } }, REVIEW)).toBeDefined()
    expect(await t.panel(id, undefined, STACKS)).toMatchObject({ type: 'empty', title: 'These branches are gone' })
  })
})

describe('Collapse all in the pop-out', () => {
  it('folds and unfolds every file of Files at once, its label following whether any is open', async () => {
    const dir = repo()
    writeFileSync(join(dir, 'a.txt'), 'one\nONE\n')
    writeFileSync(join(dir, 'b.txt'), 'bee\nBEE\n')
    const t = await start()
    const id = t.create('Repo', [dir])
    const foldButton = (view: ExtensionView) => viewsIn(view).find((v) => v.type === 'button' && /^(Collapse|Expand) all$/.test(v.label)) as Extract<ExtensionView, { type: 'button' }>
    const opens = (view: ExtensionView) => sectionsIn(view).map((s) => s.open)
    await t.panel(id, undefined, REVIEW)
    let view = await t.panel(id, { action: { name: 'stack-tab', value: 'files' } }, REVIEW)
    expect(foldButton(view)).toMatchObject({ label: 'Collapse all', icon: 'collapse', action: { name: 'stack-fold-all', value: true } })
    expect(opens(view)).toEqual([true, true])
    expect(sectionsIn(view).map((s) => [s.fold, s.key])).toEqual([['stack-fold', 'uncommitted:a.txt'], ['stack-fold', 'uncommitted:b.txt']])
    view = await t.panel(id, { action: foldButton(view).action }, REVIEW)
    expect(opens(view)).toEqual([false, false])
    expect(foldButton(view)).toMatchObject({ label: 'Expand all', action: { name: 'stack-fold-all', value: false } })
    view = await t.panel(id, { action: { name: 'stack-fold', value: { key: 'uncommitted:b.txt', open: true } } }, REVIEW)
    expect(opens(view)).toEqual([false, true])
    expect(foldButton(view).label).toBe('Collapse all')
    view = await t.panel(id, { action: foldButton(view).action }, REVIEW)
    view = await t.panel(id, { action: foldButton(view).action }, REVIEW)
    expect(opens(view)).toEqual([true, true])
    // The tab's cards don't fold, so it has no such button.
    expect(viewsIn(await t.panel(id)).some((v) => v.type === 'button' && /all$/.test(v.label))).toBe(false)
  })
})

describe('settings', () => {
  it('Remove merged checkouts opens with one line on what it deletes and what it never does', () => {
    const setting = createGitExtension().settings!.find((s) => s.key === 'cleanup')!
    const first = setting.description!.split(/(?<=\.) /)[0]!
    expect(first).toMatch(/^Deletes a space’s checkout and its local branch once merged; never one with uncommitted changes\.$/)
  })
})

describe('the status line', () => {
  const state = (over: Partial<RepoState>): RepoState => ({
    target: { folder: '/r', path: '/r', checkout: { folder: '/r', path: '/r', branch: 'feat' } },
    branch: 'feat',
    base: 'main',
    remote: true,
    committed: [{ path: 'a.ts', added: 40, removed: 12 }],
    uncommitted: [{ path: 'b.ts', added: 3, removed: 1, viewed: true }, { path: 'a.ts', added: 1, removed: 0 }],
    ...over,
  })

  it('says how much changed in plain words, and where it stands only when that matters', () => {
    // a.ts changed both committed and since counts once.
    expect(statusLine(state({ upstream: 'origin/feat', ahead: 0, behind: 0 }))).toBe('2 files changed · +44 −13 · 1 of 3 read')
    expect(statusLine(state({ upstream: 'origin/feat', ahead: 3, behind: 2 }))).toBe('2 files changed · +44 −13 · not pushed · behind by 2 commits · 1 of 3 read')
    expect(statusLine(state({}))).toContain('not pushed')
    expect(statusLine(state({ committed: [], uncommitted: [] }))).toBe('No changes')
    expect(statusLine(state({ branch: 'HEAD', detached: 'abc1234', remote: false, committed: [], uncommitted: [] }))).toBe('No changes · no branch')
  })

  it('puts the git details on one short line under it, worded plainly', () => {
    // Ahead and behind are already on the status line, so this line doesn't say them again.
    expect(whereText(state({ upstream: 'origin/feat', ahead: 3, behind: 1 }))).toBe('On feat · from main')
    expect(whereText(state({ upstream: 'origin/feat', ahead: 0, behind: 0 }))).toBe('On feat · from main · up to date with origin/feat')
    expect(whereText(state({ branch: 'HEAD', detached: 'abc1234' }))).toBe('No branch, at abc1234 · from main')
    // The pop-out shows it as text, never as a hover on the status line.
    const head = checkoutHead(state({ upstream: 'origin/feat', ahead: 0, behind: 0 }))
    expect(head[2]).toEqual({ type: 'text', text: 'On feat · from main · up to date with origin/feat', tone: 'faint', small: true })
    expect(textOf(head[1]!)).toEqual(['2 files changed · +44 −13'])
  })
})

describe('one list of files', () => {
  it('sorts every changed file by path, and marks the two rows of a file changed both committed and since', () => {
    const rows = filesOf({
      committed: [{ path: 'b.ts', added: 1, removed: 0 }, { path: 'a.ts', added: 2, removed: 0 }],
      uncommitted: [{ path: 'c.ts', added: 1, removed: 1 }, { path: 'a.ts', added: 1, removed: 0 }],
    })
    expect(rows.map((r) => [r.file.path, r.group, r.twice])).toEqual([
      ['a.ts', 'uncommitted', true],
      ['a.ts', 'committed', true],
      ['b.ts', 'committed', false],
      ['c.ts', 'uncommitted', false],
    ])
  })

  it('lists no files in the tab: its card counts them and opens them all in the pop-out', () => {
    const state: RepoState = {
      target: { folder: '/r', path: '/r' },
      branch: 'main',
      committed: [],
      uncommitted: ['f', 'e', 'd', 'c', 'b', 'a', 'g'].map((p) => ({ path: `${p}.ts`, added: 1, removed: 0 })),
    }
    const section = checkoutSection(state)
    expect(checkoutsIn(section)).toEqual([])
    expect(textOf(section)).toEqual(['r', '7 files changed · +7 −0'])
    expect(section).toMatchObject({ action: { name: 'popout', value: { path: '/r' } }, popup: REVIEW })
    expect(section.hint).toBeUndefined()
  })
})
