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
      { folder: '/repo', path: dir, branch: 'kothar-worker/app/w1-fix', from: 'kothar/app', countFrom: start, worker: 'w1', name: 'FIX: make it work', state: 'review' },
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
const tabs = (view: ExtensionView) => (views(view).find((v) => v.type === 'segmented') as Extract<ExtensionView, { type: 'segmented' }>).options.map((o) => o.label)

it("opens a subagent's card on the pull-request-style review, with only its own files and its uncommitted ones marked", async () => {
  const { dir, start } = subagentCopy()
  const { draw, act } = setup(dir, start)
  const card = views(await draw(PANEL)).find((v): v is Extract<ExtensionView, { type: 'section' }> => v.type === 'section')!
  expect(card).toMatchObject({ title: 'FIX’s changes', popup: REVIEW, action: { name: 'popout', value: { path: dir } } })
  await act(card.action, PANEL)

  const overview = await draw(REVIEW)
  // Its own work: one committed file and two not committed; none of the three files waiting below it.
  expect(tabs(overview)).toEqual(['Overview', 'Files 3', 'Commits 1'])
  const files = rows(overview).filter((r) => r.action?.name === 'stack-goto')
  expect(files.map((r) => [r.label, r.badges?.some((b) => b.text === 'not committed') ?? false])).toEqual([
    ['a.txt', true],
    ['new.txt', true],
    ['own.txt', false],
  ])
  expect(texts(overview)).toEqual(expect.arrayContaining(['FIX’s changes', 'Adds the file the fix needs.', 'Merge, Squash, Keep or Discard it under its report in the chat.']))
  expect(texts(overview).some((t) => t.startsWith('3 files changed'))).toBe(true)
  expect(texts(overview).join('\n')).not.toMatch(/x1\.txt/)

  // Files: every diff in one scroll, the uncommitted ones included.
  await act({ name: 'stack-tab', value: 'files' }, REVIEW)
  const all = await draw(REVIEW)
  const diffs = views(all).flatMap((v) => (v.type === 'diff' ? [v.text] : []))
  expect(diffs).toHaveLength(3)
  expect(diffs.join('\n')).toContain('+TWO')
  expect(diffs.join('\n')).toContain('+fresh')
  expect(diffs.join('\n')).toContain('+mine')
  expect(diffs.join('\n')).not.toContain('x1.txt')

  // Commits: only its own.
  await act({ name: 'stack-tab', value: 'commits' }, REVIEW)
  const commits = await draw(REVIEW)
  expect(rows(commits).filter((r) => r.action?.name === 'stack-commit').map((r) => r.label)).toEqual(['Own: one file'])
})

it('shows no Commits tab for a copy with nothing committed of its own', async () => {
  const { dir } = subagentCopy()
  const head = sh(dir, 'rev-parse', 'HEAD').trim()
  const { draw, act } = setup(dir, head)
  await act({ name: 'popout', value: { path: dir } }, PANEL)
  const view = await draw(REVIEW)
  expect(tabs(view)).toEqual(['Overview', 'Files 2'])
})
