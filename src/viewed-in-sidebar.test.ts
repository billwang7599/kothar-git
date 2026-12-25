import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { ChatDetail, ExtensionContext, ExtensionHost, ExtensionListItem, ExtensionStorage, ExtensionView } from '@kothar/extension-api'
import { sandboxingMachine } from '@kothar/core/test-machine'
import { createGitExtension, PANEL, REVIEW } from './index.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=T', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' })

// A repo with two files changed and one new.
function repo() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kothar-git-viewed-')))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  sh(dir, 'init', '-q', '-b', 'main')
  writeFileSync(join(dir, 'cart.ts'), 'export const a = 1\n')
  writeFileSync(join(dir, 'money.ts'), 'export const b = 1\n')
  sh(dir, 'add', '.')
  sh(dir, 'commit', '-q', '-m', 'first')
  writeFileSync(join(dir, 'cart.ts'), 'export const a = 2\n')
  writeFileSync(join(dir, 'money.ts'), 'export const b = 2\n')
  writeFileSync(join(dir, 'refund.ts'), 'export const c = 1\n')
  return dir
}

// The Git tab and its pop-out on one space, sharing one chat storage as the host gives them.
function setup(dir: string) {
  const files = new Map<string, string>()
  const storage = {
    read: (name: string) => files.get(name),
    write: (name: string, text: string) => void files.set(name, text),
    remove: (name: string) => void files.delete(name),
    list: () => [...files.keys()],
  } as unknown as ExtensionStorage
  const chat = { id: 's1', keepsContext: true } as unknown as ChatDetail
  const run: ExtensionHost['run'] = (command, args, options) => sandboxingMachine.run(command, args, { ...options, cwd: options?.cwd ?? process.cwd() })
  const host = {
    run,
    space: () => ({ id: 's1', checkouts: [], workerCheckouts: [], folders: [{ path: dir, git: true }] }),
    chatStorage: () => storage,
    spaceValues: () => ({ hideWhitespace: false }),
    chats: () => [chat],
    chat: () => chat,
    refresh: () => {},
    now: () => new Date('2026-11-29T00:00:00.000Z'),
  } as unknown as ExtensionHost
  const extension = createGitExtension()
  const context = { host, values: { cleanup: false } } as unknown as ExtensionContext
  const panel = (id: string) => extension.panels!.find((p) => p.id === id)!
  return {
    draw: (id = PANEL) => panel(id).render(chat, context) as Promise<ExtensionView>,
    act: (action: ExtensionListItem['action'], id = PANEL) => panel(id).onAction!(action!, chat, context),
  }
}

const views = (view: ExtensionView): ExtensionView[] => [
  view,
  ...('children' in view && Array.isArray(view.children) ? view.children.flatMap(views) : []),
  ...(view.type === 'split' ? [...views(view.side), ...views(view.main)] : []),
]
const textsOf = (view: ExtensionView) => views(view).flatMap((v) => (v.type === 'text' ? [v.text] : []))

// A file's section in the review, and its Read tick on its header.
const section = (view: ExtensionView, path: string) => views(view).find((v): v is Extract<ExtensionView, { type: 'section' }> => v.type === 'section' && v.title === path)!
const tick = (view: ExtensionView, path: string) => section(view, path).buttons!.at(-1) as Extract<ExtensionView, { type: 'button' }>
const review = async (draw: (id?: string) => Promise<ExtensionView>, act: (a: ExtensionListItem['action'], id?: string) => void | Promise<void>, dir: string) => {
  await act({ name: 'open', value: { kind: 'worktree', path: dir } })
  return draw(REVIEW)
}

it('gives every file of the review a Read tick that marks it and folds it, counted beside the files', async () => {
  const dir = repo()
  const { draw, act } = setup(dir)
  let view = await review(draw, act, dir)
  for (const file of ['cart.ts', 'money.ts', 'refund.ts']) {
    expect(tick(view, file)).toMatchObject({ label: 'Mark as read', icon: 'check', pressed: false })
    expect(section(view, file).open).toBe(true)
  }
  expect(textsOf(view)).toContain('3 files · 0 read')
  await act(tick(view, 'cart.ts').action, REVIEW)
  view = await draw(REVIEW)
  expect(tick(view, 'cart.ts')).toMatchObject({ label: 'Read', icon: 'check', pressed: true })
  // Read, it folds away.
  expect(section(view, 'cart.ts').open).toBe(false)
  expect(tick(view, 'money.ts').label).toBe('Mark as read')
  expect(textsOf(view)).toContain('3 files · 1 read')
  await act(tick(view, 'cart.ts').action, REVIEW)
  view = await draw(REVIEW)
  expect(tick(view, 'cart.ts').label).toBe('Mark as read')
  expect(section(view, 'cart.ts').open).toBe(true)
  expect(textsOf(view)).toContain('3 files · 0 read')
})

it('clears the mark when the file changes again, and says it changed since it was read', async () => {
  const dir = repo()
  const { draw, act } = setup(dir)
  let view = await review(draw, act, dir)
  await act(tick(view, 'refund.ts').action, REVIEW)
  await act(tick(view, 'money.ts').action, REVIEW)
  expect(textsOf(await draw(REVIEW))).toContain('3 files · 2 read')
  writeFileSync(join(dir, 'refund.ts'), 'export const c = 2\n')
  await act({ name: 'refresh' })
  view = await draw(REVIEW)
  expect(tick(view, 'refund.ts').label).toBe('Mark as read')
  expect(section(view, 'refund.ts').badges?.map((b) => b.text)).toContain('changed since you read it')
  expect(tick(view, 'money.ts').label).toBe('Read')
  expect(textsOf(view)).toContain('3 files · 1 read')
})

it('lists no files and no Read buttons in the tab: one row for the worktree opens them in the review', async () => {
  const dir = repo()
  const { draw } = setup(dir)
  const tab = await draw(PANEL)
  const items = views(tab).flatMap((v) => (v.type === 'list' ? v.items : []))
  expect(items.map((i) => i.label)).toEqual(['This space’s worktree'])
  expect(items[0]).toMatchObject({ popup: REVIEW, action: { name: 'open', value: { kind: 'worktree', path: dir } } })
  expect(views(tab).some((v) => v.type === 'button' && /viewed|read/i.test(v.label))).toBe(false)
})
