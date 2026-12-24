import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ChatDetail, ExtensionContext, ExtensionHost, ExtensionStorage, ExtensionView } from '@kothar/extension-api'
import { sandboxingMachine } from '@kothar/core/test-machine'
import { repoFileOf } from './file-links.ts'
import { createGitExtension, REVIEW } from './index.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=T', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' })

const tempDir = (name: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `kothar-git-links-${name}-`)))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// A repo with cart.ts changed and docs/guide.md, a folder and a binary file left as they were.
function repo() {
  const dir = tempDir('repo')
  sh(dir, 'init', '-q', '-b', 'main')
  writeFileSync(join(dir, 'cart.ts'), Array.from({ length: 60 }, (_, i) => `export const n${i + 1} = ${i + 1}`).join('\n') + '\n')
  mkdirSync(join(dir, 'docs'))
  writeFileSync(join(dir, 'docs', 'guide.md'), '# Guide\n\nStep one\nStep two\n')
  writeFileSync(join(dir, 'logo.bin'), Buffer.from([1, 0, 2, 0]))
  sh(dir, 'add', '.')
  sh(dir, 'commit', '-q', '-m', 'first')
  writeFileSync(join(dir, 'cart.ts'), Array.from({ length: 60 }, (_, i) => `export const n${i + 1} = ${i === 39 ? 'changed' : i + 1}`).join('\n') + '\n')
  return dir
}

function setup(folders: { path: string; git: boolean }[]) {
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
    space: () => ({ id: 's1', checkouts: [], workerCheckouts: [], folders }),
    chatStorage: () => storage,
    spaceValues: () => ({ hideWhitespace: false }),
    chats: () => [chat],
    chat: () => chat,
    refresh: () => {},
    now: () => new Date('2026-11-30T00:00:00.000Z'),
  } as unknown as ExtensionHost
  const extension = createGitExtension()
  const context = { host, values: { cleanup: false } } as unknown as ExtensionContext
  const review = extension.panels!.find((p) => p.id === REVIEW)!
  return {
    extension,
    shown: () => extension.fileOpener!.shown!(chat, context),
    open: (path: string, line?: number) => extension.fileOpener!.open({ path, ...(line && { line }) }, chat, context),
    draw: () => review.render(chat, context) as Promise<ExtensionView>,
    act: (name: string, value?: unknown) => review.onAction!({ name, value: value as never }, chat, context),
  }
}

const views = (view: ExtensionView): ExtensionView[] => [
  view,
  ...('children' in view && Array.isArray(view.children) ? view.children.flatMap(views) : []),
  ...(view.type === 'split' ? [...views(view.side), ...views(view.main)] : []),
]
const find = <T extends ExtensionView['type']>(view: ExtensionView, type: T) =>
  views(view).find((v): v is Extract<ExtensionView, { type: T }> => v.type === type)
const mainOf = (view: ExtensionView) => (view.type === 'split' ? view.main : view)

describe('file links in Git', () => {
  it('opens the pop-out on the pop-out panel, labelled Open in Git, only for chats with a repo', () => {
    const dir = repo()
    expect(setup([{ path: dir, git: true }]).extension.fileOpener).toMatchObject({ label: 'Open in Git', panel: REVIEW })
    expect(setup([{ path: dir, git: true }]).shown()).toBe(true)
    expect(setup([{ path: tempDir('plain'), git: false }]).shown()).toBe(false)
  })

  it('a changed file opens on its diff, at the link’s line', async () => {
    const dir = repo()
    const t = setup([{ path: dir, git: true }])
    expect(await t.open(join(dir, 'cart.ts'), 40)).toBe(true)
    const view = mainOf(await t.draw())
    const section = views(view).find((v) => v.type === 'section' && v.title === 'cart.ts')!
    expect(section).toMatchObject({ goTo: expect.any(String) })
    const diff = find(section, 'diff')!
    expect(diff.goTo).toEqual({ key: expect.any(String), line: 40 })
    // Each click jumps again, with a key of its own.
    await t.open(join(dir, 'cart.ts'), 40)
    expect(find(mainOf(await t.draw()), 'diff')!.goTo!.key).not.toBe(diff.goTo!.key)
  })

  it('an unchanged file shows as it is, numbered and at its line, with Open in editor; picking a changed file leaves it', async () => {
    const dir = repo()
    const t = setup([{ path: dir, git: true }])
    expect(await t.open(join(dir, 'docs', 'guide.md'), 3)).toBe(true)
    let main = mainOf(await t.draw())
    expect(find(main, 'diff')).toBeUndefined()
    expect(find(main, 'code')).toMatchObject({ text: '# Guide\n\nStep one\nStep two', language: 'md', lineNumbers: true, goTo: { line: 3 } })
    expect(views(main).some((v) => v.type === 'text' && v.text === 'docs/guide.md')).toBe(true)
    expect(views(main).find((v) => v.type === 'button' && v.label === 'Open in editor')).toMatchObject({
      action: { name: 'edit', value: { path: dir, file: 'docs/guide.md', line: 3 } },
    })
    await t.act('goto', 'uncommitted:cart.ts')
    main = mainOf(await t.draw())
    expect(find(main, 'code')).toBeUndefined()
    expect(find(main, 'diff')!.goTo).toBeUndefined()
  })

  it('a binary file says so instead of showing its bytes', async () => {
    const dir = repo()
    const t = setup([{ path: dir, git: true }])
    await t.open(join(dir, 'logo.bin'))
    const main = mainOf(await t.draw())
    expect(find(main, 'code')).toBeUndefined()
    expect(find(main, 'empty')).toMatchObject({ text: 'A binary file. Open it in your editor.' })
  })

  it('leaves folders and files outside the chat’s repos to the editor', async () => {
    const dir = repo()
    const other = tempDir('other')
    writeFileSync(join(other, 'notes.md'), 'hi\n')
    const t = setup([{ path: dir, git: true }])
    expect(await t.open(join(dir, 'docs'))).toBe(false)
    expect(await t.open(join(other, 'notes.md'))).toBe(false)
  })

  it('finds the innermost repo holding a path, and nothing for one outside them all', () => {
    expect(repoFileOf('/w/app/src/a.ts', ['/w/app', '/w/app/src'])).toEqual({ path: '/w/app/src', file: 'a.ts' })
    expect(repoFileOf('/w/app/src/a.ts', ['/w/apps'])).toBeUndefined()
    expect(repoFileOf('/w/app', ['/w/app'])).toBeUndefined()
  })
})
