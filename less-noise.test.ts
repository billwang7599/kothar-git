import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { ChatDetail, ExtensionContext, ExtensionHost, ExtensionListItem, ExtensionStorage, ExtensionView } from '@kothar/extension-api'
import { sandboxingMachine } from '@kothar/core/test-machine'
import { createGitExtension, diffOf, repoState, REVIEW } from './index.ts'
import { generatedByAttributes, generatedKind, staleTicks, viewKey } from './less-noise.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=T', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' })

function repo() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kothar-git-r20b-')))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  sh(dir, 'init', '-q', '-b', 'main')
  writeFileSync(join(dir, 'long.txt'), Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join('\n') + '\n')
  writeFileSync(join(dir, 'style.css'), 'body {\n    margin: 0;\n}\n')
  writeFileSync(join(dir, 'package-lock.json'), '{\n  "v": 1\n}\n')
  mkdirSync(join(dir, 'src'))
  writeFileSync(join(dir, 'src/schema.gen.ts'), 'export const a = 1\n')
  writeFileSync(join(dir, '.gitattributes'), 'src/schema.gen.ts linguist-generated\n')
  sh(dir, 'add', '.')
  sh(dir, 'commit', '-q', '-m', 'first')
  writeFileSync(join(dir, 'long.txt'), Array.from({ length: 100 }, (_, i) => `line ${i === 49 ? 'FIFTY' : i + 1}`).join('\n') + '\n')
  writeFileSync(join(dir, 'style.css'), 'body {\n  margin: 0;\n}\n')
  writeFileSync(join(dir, 'package-lock.json'), '{\n  "v": 2,\n  "w": 3\n}\n')
  writeFileSync(join(dir, 'src/schema.gen.ts'), 'export const a = 2\n')
  return dir
}

const run: ExtensionHost['run'] = (command, args, options) => sandboxingMachine.run(command, args, { ...options, cwd: options?.cwd ?? process.cwd() })

function memoryStorage(): ExtensionStorage {
  const files = new Map<string, string>()
  return {
    read: (name: string) => files.get(name),
    write: (name: string, text: string) => void files.set(name, text),
    append: (name: string, text: string) => void files.set(name, (files.get(name) ?? '') + text),
    remove: (name: string) => void files.delete(name),
    list: () => [...files.keys()],
  } as unknown as ExtensionStorage
}

// A space on dir, with the host calls the Git panels make.
function setup(dir: string) {
  const storage = memoryStorage()
  const spaceValues: Record<string, unknown> = { hideWhitespace: false }
  const opened: [string, string, number | undefined][] = []
  const chat = { id: 's1', keepsContext: true } as unknown as ChatDetail
  const host = {
    run,
    space: () => ({ id: 's1', checkouts: [], workerCheckouts: [], folders: [{ path: dir, git: true }] }),
    chatStorage: () => storage,
    spaceValues: () => spaceValues,
    chats: () => [chat],
    chat: () => chat,
    refresh: () => {},
    now: () => new Date('2026-11-28T00:00:00.000Z'),
    openInEditor: async (chatId: string, path: string, line?: number) => void opened.push([chatId, path, line]),
  } as unknown as ExtensionHost
  const extension = createGitExtension()
  const popup = extension.panels!.find((p) => p.id === REVIEW)!
  const context = { host, values: { cleanup: false } } as unknown as ExtensionContext
  return {
    spaceValues,
    opened,
    stored: () => storage.read('review-viewed.json'),
    draw: async () => (await popup.render(chat, context)) as Extract<ExtensionView, { type: 'split' }>,
    act: (name: string, value?: unknown) => popup.onAction!({ name, value } as never, chat, context),
  }
}

const views = (view: ExtensionView): ExtensionView[] => [
  view,
  ...('children' in view && Array.isArray(view.children) ? view.children.flatMap(views) : []),
  ...(view.type === 'split' ? [...views(view.side), ...views(view.main)] : []),
]
const rows = (view: ExtensionView): ExtensionListItem[] => views(view).flatMap((v) => (v.type === 'list' ? v.items : []))
const row = (view: ExtensionView, path: string) => rows(view).find((r) => r.label === path)!
const pick = (dir: string, file: string) => ({ path: dir, group: 'uncommitted', file })

it('names lock, minified and map files by their names, and reads generated marks from .gitattributes', () => {
  expect(generatedKind('web/package-lock.json')).toBe('lock file')
  expect(generatedKind('Cargo.lock')).toBe('lock file')
  expect(generatedKind('dist/app.min.js')).toBe('minified')
  expect(generatedKind('dist/app.js.map')).toBe('source map')
  expect(generatedKind('src/app.ts')).toBeUndefined()
  const out = ['a.ts', 'linguist-generated', 'set', 'a.ts', 'diff', 'unspecified', 'b.bin', 'linguist-generated', 'unspecified', 'b.bin', 'diff', 'unset', 'c.ts', 'linguist-generated', 'unspecified', 'c.ts', 'diff', 'unspecified', ''].join('\0')
  expect([...generatedByAttributes(out)]).toEqual(['a.ts', 'b.bin'])
})

it('fetches diffs with more context, so the view has long unchanged runs to fold', async () => {
  const dir = repo()
  const state = await repoState(run, { folder: dir, path: dir })
  const diff = await diffOf(run, state, 'uncommitted', 'long.txt')
  expect(diff).toContain('@@ -25,51 +25,51 @@')
  expect(diff).toContain(' line 25')
})

// The pop-out's Files, every file's section in one scroll.
const sectionOf = (view: ExtensionView, path: string) => views(view).find((v): v is Extract<ExtensionView, { type: 'section' }> => v.type === 'section' && v.title === path)!
const diffOf_ = (view: ExtensionView, path: string) => views(sectionOf(view, path)).find((v) => v.type === 'diff') as Extract<ExtensionView, { type: 'diff' }> | undefined
// The checkout's row in the side list: its status line counts the files read.
const status = (view: ExtensionView) => rows(view).find((r) => r.action?.name === 'checkout')!.description ?? ''

it('folds a lock file with its counts, opens it when asked, and keeps the files worth reading open', async () => {
  const dir = repo()
  const { draw, act } = setup(dir)
  let view = await draw()
  expect(row(view, 'package-lock.json').badges?.map((b) => b.text)).toEqual(['not committed', 'lock file'])
  expect(row(view, 'src/schema.gen.ts').badges?.map((b) => b.text)).toEqual(['not committed', 'generated'])
  expect(row(view, 'long.txt').badges?.map((b) => b.text)).toEqual(['not committed'])
  await act('stack-tab', 'files')
  view = await draw()
  expect(sectionOf(view, 'long.txt')).toMatchObject({ open: true })
  expect(diffOf_(view, 'long.txt')).toMatchObject({ open: 'edit@uncommitted:long.txt' })
  expect(sectionOf(view, 'package-lock.json')).toMatchObject({ open: false, badges: expect.arrayContaining([{ text: '+2 −1', tone: 'faint' }, { text: 'lock file', tone: 'faint' }]) })
  await act('stack-fold', { key: 'uncommitted:package-lock.json', open: true })
  view = await draw()
  expect(sectionOf(view, 'package-lock.json').open).toBe(true)
  expect(diffOf_(view, 'package-lock.json')).toMatchObject({ text: expect.stringContaining('"w": 3') })
})

it('hides whitespace changes when the space says so, keeping the file listed as whitespace only', async () => {
  const dir = repo()
  const { draw, act, spaceValues } = setup(dir)
  let view = await draw()
  // In the side list's ⋯, as a ticked item, not a switch at the top.
  const menu = views(view.side).find((v) => v.type === 'menu') as Extract<ExtensionView, { type: 'menu' }>
  expect(menu.items).toContainEqual(expect.objectContaining({ label: 'Hide whitespace-only changes', checked: false, action: { name: 'whitespace', value: true } }))
  expect(views(view.side).find((v) => v.type === 'switch')).toBeUndefined()
  expect(row(view, 'style.css').detail).toBe('+1 −1')
  spaceValues.hideWhitespace = true
  view = await draw()
  expect(row(view, 'style.css').detail).toBe('whitespace only')
  await act('stack-tab', 'files')
  view = await draw()
  expect(views(sectionOf(view, 'style.css')).find((v) => v.type === 'empty')).toMatchObject({ text: expect.stringContaining('Only whitespace changed') })
  spaceValues.hideWhitespace = false
  await act('refresh')
  view = await draw()
  expect(diffOf_(view, 'style.css')).toMatchObject({ text: expect.stringContaining('+  margin: 0;') })
})

it('ticks a file read, counts it in the status line, and clears the tick when the file changes again', async () => {
  const dir = repo()
  const { draw, act } = setup(dir)
  await draw()
  await act('viewed', pick(dir, 'long.txt'))
  await act('viewed', pick(dir, 'style.css'))
  let view = await draw()
  expect(status(view)).toMatch(/ · 2 of 4 read$/)
  expect(row(view, 'long.txt').badges).toContainEqual({ text: 'read', tone: 'faint' })
  writeFileSync(join(dir, 'long.txt'), 'rewritten\n')
  await act('refresh')
  view = await draw()
  expect(status(view)).toMatch(/ · 1 of 4 read$/)
  expect(row(view, 'long.txt').badges).not.toContainEqual({ text: 'read', tone: 'faint' })
  // A second click takes a tick off.
  await act('viewed', pick(dir, 'style.css'))
  view = await draw()
  expect(status(view).endsWith(' read')).toBe(false)
})

it('opens a file in the editor, at the line its diff sent', async () => {
  const dir = repo()
  const { draw, act, opened } = setup(dir)
  await draw()
  await act('edit@uncommitted:long.txt', { line: 50 })
  await act('edit', pick(dir, 'style.css'))
  expect(opened).toEqual([
    ['s1', join(dir, 'long.txt'), 50],
    ['s1', join(dir, 'style.css'), undefined],
  ])
})

it('says what an empty Git view means and what fills it', async () => {
  const dir = repo()
  sh(dir, 'add', '.')
  sh(dir, 'commit', '-q', '-m', 'second')
  const { draw } = setup(dir)
  const view = await draw()
  expect(views(view.main).find((v) => v.type === 'empty')).toMatchObject({
    type: 'empty',
    title: 'No changes yet',
    text: expect.stringContaining('When an agent edits files here'),
  })
})

it('drops ticks for files no longer listed in a shown repo, and keeps those of repos not shown', () => {
  const viewed = {
    [viewKey('/r', 'uncommitted', 'a.ts')]: 'x',
    [viewKey('/r', 'uncommitted', 'gone.ts')]: 'y',
    [viewKey('/r', 'committed', 'a.ts')]: 'z',
    [viewKey('/other', 'uncommitted', 'b.ts')]: 'w',
  }
  const listed = new Set([viewKey('/r', 'uncommitted', 'a.ts')])
  expect(staleTicks(viewed, new Set(['/r']), listed)).toEqual([viewKey('/r', 'uncommitted', 'gone.ts'), viewKey('/r', 'committed', 'a.ts')])
})

it('V in a diff ticks its file, and a tick for a file that left the list is dropped from storage', async () => {
  const dir = repo()
  const { draw, act, stored } = setup(dir)
  await draw()
  await act('stack-tab', 'files')
  let view = await draw()
  expect(diffOf_(view, 'long.txt')).toMatchObject({ viewed: 'viewed@uncommitted:long.txt' })
  await act('viewed@uncommitted:long.txt')
  await act('viewed', pick(dir, 'style.css'))
  view = await draw()
  expect(status(view)).toMatch(/ · 2 of 4 read$/)
  expect(sectionOf(view, 'long.txt').buttons![0]).toMatchObject({ label: 'Mark as unread' })
  execFileSync('git', ['-C', dir, 'checkout', '--', 'style.css'])
  await act('refresh')
  await draw()
  expect(Object.keys(JSON.parse(stored() ?? '{}')).map((k) => k.split('\n').at(-1))).toEqual(['long.txt'])
})
