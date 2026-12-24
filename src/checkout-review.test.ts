import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { ChatDetail, ExtensionContext, ExtensionHost, ExtensionListItem, ExtensionStorage, ExtensionView, SpaceDetail } from '@kothar/extension-api'
import { sandboxingMachine } from '@kothar/core/test-machine'
import { createGitExtension, PANEL, REVIEW } from './index.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=T', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' })

// A real throwaway repo: the space's branch, other work waiting for review on top of it, and a subagent's copy branched
// from that, with one file of its own committed, one changed and one new, neither committed yet.
function subagentCopy() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kothar-git-review-all-')))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  sh(dir, 'init', '-q', '-b', 'main')
  writeFileSync(join(dir, 'a.txt'), 'one\n')
  sh(dir, 'add', '.')
  sh(dir, 'commit', '-q', '-m', 'first')
  sh(dir, 'checkout', '-q', '-b', 'kothar/app')
  sh(dir, 'checkout', '-q', '-b', 'others')
  for (const name of ['x1.txt', 'x2.txt', 'x3.txt']) writeFileSync(join(dir, name), `${name}\n`)
  sh(dir, 'add', '.')
  sh(dir, 'commit', '-q', '-m', 'Others: three files')
  const start = sh(dir, 'rev-parse', 'HEAD').trim()
  sh(dir, 'checkout', '-q', '-b', 'kothar-worker/app/w1-fix')
  writeFileSync(join(dir, 'own.txt'), 'mine\n')
  sh(dir, 'add', '.')
  sh(dir, 'commit', '-q', '-m', 'Own: one file', '-m', 'Adds the file the fix needs.')
  writeFileSync(join(dir, 'a.txt'), 'one\nTWO\n')
  writeFileSync(join(dir, 'new.txt'), 'fresh\n')
  return { dir, start }
}

function setup(dir: string, start: string) {
  const files = new Map<string, string>()
  const storage = {
    read: (name: string) => files.get(name),
    write: (name: string, text: string) => void files.set(name, text),
    append: (name: string, text: string) => void files.set(name, (files.get(name) ?? '') + text),
    remove: (name: string) => void files.delete(name),
    list: () => [...files.keys()],
  } as unknown as ExtensionStorage
  const space: SpaceDetail = {
    id: 's1',
    name: 'App',
    folders: [],
    checkouts: [],
    workerCheckouts: [
      { folder: '/repo', path: dir, branch: 'kothar-worker/app/w1-fix', from: 'kothar/app', countFrom: start, worker: 'w1', name: 'FIX', state: 'review' },
    ],
  }
  const chat = { id: 's1', keepsContext: true } as unknown as ChatDetail
  const run: ExtensionHost['run'] = (command, args, options) => sandboxingMachine.run(command, args, { ...options, cwd: options?.cwd ?? process.cwd() })
  const host = {
    run,
    space: () => space,
    chatStorage: () => storage,
    spaceValues: () => ({ hideWhitespace: false }),
    chats: () => [chat],
    chat: () => chat,
    refresh: () => {},
    now: () => new Date('2026-12-04T00:00:00.000Z'),
  } as unknown as ExtensionHost
  const extension = createGitExtension()
  const context = { host, values: { cleanup: false } } as unknown as ExtensionContext
  const panel = (id: string) => extension.panels!.find((p) => p.id === id)!
  return {
    draw: (id: string) => panel(id).render(chat, context) as Promise<ExtensionView>,
    act: (action: ExtensionListItem['action'], id: string) => panel(id).onAction!(action!, chat, context),
  }
}

const views = (view: ExtensionView): ExtensionView[] => [
  view,
  ...('children' in view && Array.isArray(view.children) ? view.children.flatMap(views) : []),
  ...(view.type === 'section' ? (view.buttons ?? []) : []),
  ...(view.type === 'split' ? [...views(view.side), ...views(view.main)] : []),
]
const rows = (view: ExtensionView) => views(view).flatMap((v) => (v.type === 'list' ? v.items : []))
const texts = (view: ExtensionView) => views(view).flatMap((v) => (v.type === 'text' || v.type === 'heading' ? [v.text] : []))
const tabs = (view: ExtensionView) => (views(view).find((v) => v.type === 'segmented') as Extract<ExtensionView, { type: 'segmented' }> | undefined)?.options.map((o) => o.label)
const fileSections = (view: ExtensionView) => views(view).filter((v): v is Extract<ExtensionView, { type: 'section' }> => v.type === 'section' && v.children.some((c) => c.type === 'diff'))

it("opens a subagent's row on the review: its own files, its uncommitted ones marked, and what it's compared with", async () => {
  const { dir, start } = subagentCopy()
  const { draw, act } = setup(dir, start)
  const row = rows(await draw(PANEL)).find((r) => r.label === 'FIX')!
  expect(row).toMatchObject({ popup: REVIEW, action: { name: 'open', value: { kind: 'worktree', path: dir } } })
  expect(row.description).toMatch(/^Subagent done, waiting for you · 3 files · /)
  await act(row.action, PANEL)

  const review = await draw(REVIEW)
  // What it is and what it's compared with, at the top.
  expect(texts(review)).toEqual(expect.arrayContaining(['FIX']))
  expect(texts(review).join('\n')).toMatch(/A subagent’s worktree\. The subagent is done and waiting for you/)
  expect(texts(review).join('\n')).toMatch(/Compared with kothar\/app, where the subagent started/)
  // Its own work only: one committed file and two not committed, none of the three files waiting below it.
  expect(tabs(review)).toEqual(['All changes · 3 files', 'By commit · 1'])
  expect(fileSections(review).map((s) => [s.title, s.badges?.some((b) => b.text === 'not committed') ?? false])).toEqual([
    ['a.txt', true],
    ['new.txt', true],
    ['own.txt', false],
  ])
  const diffs = views(review).flatMap((v) => (v.type === 'diff' ? [v.text] : []))
  expect(diffs.join('\n')).toContain('+TWO')
  expect(diffs.join('\n')).toContain('+fresh')
  expect(diffs.join('\n')).toContain('+mine')
  expect(diffs.join('\n')).not.toContain('x1.txt')
  // Nothing to stage, commit, push, merge or discard here.
  expect(views(review).some((v) => v.type === 'button' && /stage|commit|push|merge|squash|discard|keep/i.test(v.label))).toBe(false)

  // By commit: only its own.
  await act({ name: 'view', value: 'commits' }, REVIEW)
  const commits = await draw(REVIEW)
  expect(rows(commits).filter((r) => r.action?.name === 'commit').map((r) => r.label)).toEqual(['Own: one file'])
})

it('shows no By commit for a worktree with nothing committed of its own', async () => {
  const { dir } = subagentCopy()
  const head = sh(dir, 'rev-parse', 'HEAD').trim()
  const { draw, act } = setup(dir, head)
  await act({ name: 'open', value: { kind: 'worktree', path: dir } }, PANEL)
  expect(tabs(await draw(REVIEW))).toBeUndefined()
})
