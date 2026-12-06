import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { ChatDetail, ExtensionContext, ExtensionHost, ExtensionListItem, ExtensionProcess, ExtensionStorage, ExtensionView } from '@kothar/extension-api'
import { sandboxingMachine } from '@kothar/core/test-machine'
import { CHECKS_FILE } from './checks.ts'
import { createGitExtension, PANEL, REVIEW } from './index.ts'
import { COMMENTS_FILE } from './review.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=T', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' })

// A repo with tsc set up (a stand-in binary, never run), a.ts changed at line 2 and b.ts untouched.
function repo(withTsc = true) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kothar-git-r21-')))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  sh(dir, 'init', '-q', '-b', 'main')
  writeFileSync(join(dir, '.gitignore'), 'node_modules\n')
  if (withTsc) {
    writeFileSync(join(dir, 'tsconfig.json'), '{}\n')
    mkdirSync(join(dir, 'node_modules/.bin'), { recursive: true })
    writeFileSync(join(dir, 'node_modules/.bin/tsc'), '')
  }
  writeFileSync(join(dir, 'a.ts'), 'const a = 1\nconst b = 2\nconst c = 3\n')
  writeFileSync(join(dir, 'b.ts'), 'export {}\n')
  sh(dir, 'add', '.')
  sh(dir, 'commit', '-q', '-m', 'first')
  writeFileSync(join(dir, 'a.ts'), 'const a = 1\nconst b: number = "2"\nconst c = 3\n')
  return dir
}

const TSC = 'a.ts(2,7): error TS2322: Type \'string\' is not assignable to type \'number\'.\nb.ts(1,1): error TS1208: Cannot be compiled.\n'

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

const run: ExtensionHost['run'] = (command, args, options) => sandboxingMachine.run(command, args, { ...options, cwd: options?.cwd ?? process.cwd() })

function setup(dir: string, values: Record<string, unknown> = {}) {
  const storage = memoryStorage()
  const spawned: [string, string[], unknown][] = []
  const opened: [string, number | undefined][] = []
  const spawn: ExtensionHost['spawn'] = async (command, args, options) => {
    spawned.push([command, args, options])
    let out: ((c: string) => void) | undefined
    return {
      onOutput: (l) => void (out = l),
      onExit: (l) => queueMicrotask(() => {
        out?.(TSC)
        l(2, '')
      }),
      stop: () => {},
    } satisfies ExtensionProcess
  }
  const chat = { id: 's1', keepsContext: true } as unknown as ChatDetail
  const host = {
    run,
    spawn,
    space: () => ({ id: 's1', checkouts: [], workerCheckouts: [], folders: [{ path: dir, git: true }] }),
    chatStorage: () => storage,
    spaceValues: () => ({ hideWhitespace: false }),
    chats: () => [chat],
    chat: () => chat,
    refresh: () => {},
    error: (text: string) => {
      throw new Error(text)
    },
    now: () => new Date('2026-11-28T00:00:00.000Z'),
    openInEditor: async (_: string, path: string, line?: number) => void opened.push([path, line]),
  } as unknown as ExtensionHost
  const extension = createGitExtension()
  const popup = extension.panels!.find((p) => p.id === REVIEW)!
  const tab = extension.panels!.find((p) => p.id === PANEL)!
  const context = { host, values: { cleanup: false, checkCommands: '', ...values } } as unknown as ExtensionContext
  return {
    storage,
    spawned,
    opened,
    draw: async () => (await popup.render(chat, context)) as Extract<ExtensionView, { type: 'split' }>,
    drawTab: () => tab.render(chat, context),
    act: (name: string, value?: unknown) => popup.onAction!({ name, value } as never, chat, context),
    checked: () => vi.waitFor(() => expect(storage.read(CHECKS_FILE)).toBeDefined()),
  }
}

const views = (view: ExtensionView): ExtensionView[] => [
  view,
  ...('children' in view && Array.isArray(view.children) ? view.children.flatMap(views) : []),
  ...(view.type === 'split' ? [...views(view.side), ...views(view.main)] : []),
]
const texts = (view: ExtensionView) => views(view).flatMap((v) => (v.type === 'text' ? [v.text] : v.type === 'empty' ? [v.title ?? '', v.text] : []))
const rows = (view: ExtensionView): ExtensionListItem[] => views(view).flatMap((v) => (v.type === 'list' ? v.items : []))
// Buttons and ⋯ menu items, by label: the popup keeps Run checks in its ⋯.
const buttons = (view: ExtensionView) =>
  views(view).flatMap((v) => (v.type === 'button' ? [v.label] : v.type === 'menu' ? v.items.flatMap((i) => ('label' in i ? [i.label] : [])) : []))
const diffOf = (view: ExtensionView) => views(view).find((v) => v.type === 'diff') as Extract<ExtensionView, { type: 'diff' }> | undefined

it('Run checks runs the repo’s tsc in its root, sandboxed to the space, and draws its problems', async () => {
  const dir = repo()
  const { draw, act, spawned, checked } = setup(dir)
  expect(buttons(await draw())).toContain('Run checks')
  await act('checks')
  await checked()
  expect(spawned).toEqual([[join(dir, 'node_modules/.bin/tsc'), ['--noEmit', '--pretty', 'false', '-p', '.'], { cwd: dir, env: { NO_COLOR: '1', FORCE_COLOR: '0' }, chat: 's1' }]])
  let view = await draw()
  expect(texts(view)).toContain('2 errors from tsc')
  expect(rows(view).find((r) => r.label === 'a.ts')?.badges).toContainEqual(expect.objectContaining({ text: '1 error', tone: 'error' }))
  // The checkout's row in the side list, and its review's head, say how many the checks found.
  expect(rows(view).find((r) => r.action?.name === 'checkout')!.badges).toContainEqual(expect.objectContaining({ text: '2 errors' }))
  expect(views(view.main)).toContainEqual(expect.objectContaining({ type: 'badge', text: '2 errors' }))
  await act('stack-tab', 'files')
  view = await draw()
  expect(diffOf(view)).toMatchObject({
    annotations: [{ line: 2, column: 7, severity: 'error', source: 'tsc', rule: 'TS2322', id: '0' }],
    annotationButton: { action: 'problem-comment@uncommitted:a.ts' },
    jump: 'jump',
  })
})

it('lists problems in files the change didn’t touch, honestly, each opening the file at its line', async () => {
  const dir = repo()
  const { draw, act, opened, checked } = setup(dir)
  await act('checks')
  await checked()
  const view = await draw()
  expect(texts(view)).toContain('In files this change didn’t touch, so maybe not from it · 1 error')
  const far = rows(view).find((r) => r.label === 'b.ts:1')!
  expect(far.description).toBe('Error: Cannot be compiled.')
  await act(far.action!.name, far.action!.value)
  expect(opened).toEqual([[join(dir, 'b.ts'), 1]])
})

it('makes one problem, a file’s or all of them review comments on their lines, once each', async () => {
  const dir = repo()
  const { draw, act, storage, checked } = setup(dir)
  await act('checks')
  await checked()
  await draw()
  await act('problem-comment', '0')
  const comments = JSON.parse(storage.read(COMMENTS_FILE)!)
  expect(comments).toHaveLength(1)
  expect(comments[0]).toMatchObject({ file: 'a.ts', group: 'uncommitted', side: 'new', start: 2, end: 2, text: "tsc TS2322 error: Type 'string' is not assignable to type 'number'." })
  expect(comments[0].quote).toBe('+const b: number = "2"')
  await act('problems-comment', { path: dir })
  expect(JSON.parse(storage.read(COMMENTS_FILE)!)).toHaveLength(1)
  expect(buttons(await draw())).toContain('Send 1 comment')
  await act('stack-tab', 'files')
  expect(diffOf(await draw())!.comments).toEqual([expect.objectContaining({ start: expect.any(Number), end: expect.any(Number) })])
})

it('once files change, keeps the results as “from before the latest change” and drops the marks under lines', async () => {
  const dir = repo()
  const { draw, act, checked } = setup(dir)
  await act('checks')
  await checked()
  writeFileSync(join(dir, 'a.ts'), 'const a = 1\nconst b: number = "2"\nconst c = 4\n')
  await act('refresh')
  await draw()
  await act('stack-tab', 'files')
  let view = await draw()
  expect(diffOf(view)!.annotations).toBeUndefined()
  expect(texts(view)).toContain('Problems in this file · from before the latest change')
  expect(rows(view).find((r) => r.label === 'Line 2')?.description).toContain('is not assignable')
  await act('stack-tab', 'overview')
  view = await draw()
  expect(texts(view)).toContain('From before the latest change, so lines may have moved')
  expect(buttons(view)).toContain('Run again')
  expect(buttons(view)).not.toContain('Add the problem as a comment')
})

it('says when there’s nothing to run, with the way to add a custom command', async () => {
  const dir = repo(false)
  const { draw, act, spawned, checked } = setup(dir)
  await act('checks')
  await checked()
  const view = await draw()
  expect(spawned).toEqual([])
  expect(texts(view)).toContain('Nothing to run')
  expect(views(view)).toContainEqual({ type: 'link', text: 'Add a custom command in Settings', url: 'kothar:settings/extension:git#setting-extension-git-checkCommands' })
})

it('runs custom commands with sh and names a clean run’s tools', async () => {
  const dir = repo(false)
  const { act, spawned, draw, drawTab, checked } = setup(dir, { checkCommands: 'make lint' })
  await act('checks')
  await checked()
  expect(spawned[0]![0]).toBe('sh')
  expect(spawned[0]![1]).toEqual(['-c', 'exec 2>&1\nmake lint'])
  expect(texts(await draw())).toContain('2 errors from make lint')
  // The tab's checkout header counts the problems, which show in the pop-out; its title line has a quiet Run checks.
  const tab = await drawTab()
  expect(tab.type === 'stack' && tab.header).toContainEqual(expect.objectContaining({ type: 'button', label: 'Run checks', variant: 'ghost' }))
  const section = views(tab).find((v) => v.type === 'section')
  expect(section?.type === 'section' && section.badges).toContainEqual(expect.objectContaining({ text: '2 errors', tone: 'error' }))
})

it('Undo after deleting a comment puts it back where it was', async () => {
  const dir = repo()
  const { act, storage } = setup(dir)
  const at = '2026-11-28T00:00:00.000Z'
  const base = { path: dir, group: 'uncommitted', file: 'a.ts', side: 'new', from: { new: 1 }, to: { new: 1 }, quote: ' x', at }
  storage.write(COMMENTS_FILE, JSON.stringify([{ ...base, id: 'c1', start: 1, end: 1, text: 'one' }, { ...base, id: 'c2', start: 2, end: 2, text: 'two' }, { ...base, id: 'c3', start: 3, end: 3, text: 'three' }]))
  await act('uncomment', 'c2')
  expect(JSON.parse(storage.read(COMMENTS_FILE)!).map((c: { id: string }) => c.id)).toEqual(['c1', 'c3'])
  await act('comment', { id: 'c2', text: 'two' })
  expect(JSON.parse(storage.read(COMMENTS_FILE)!).map((c: { id: string }) => c.id)).toEqual(['c1', 'c2', 'c3'])
  await act('comment', { id: 'c9', text: 'never was' })
  expect(JSON.parse(storage.read(COMMENTS_FILE)!)).toHaveLength(3)
})
