// A worktree's review on real throwaway repos, for the tests of what it shows and does (viewer-review.ts): a repo with
// a bare origin, the Git extension with a fake host around it, and helpers that find views by kind and label.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChatDetail, ExtensionAction, ExtensionContext, ExtensionHost, ExtensionStorage, ExtensionView, SpaceDetail, WorkerCheckoutDetail } from '@kothar/extension-api'
import { sandboxingMachine } from '@kothar/core/test-machine'
import { createGitExtension, PANEL, REVIEW } from './index.ts'

export const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=T', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' })

// A temp folder, removed by cleanup().
export function tempDir(cleanups: (() => void)[], name: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `kothar-git-${name}-`)))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// A repo on main with one commit; with origin, a bare repo it was pushed to, main tracking origin/main.
export function newRepo(cleanups: (() => void)[], options: { origin?: boolean } = {}) {
  const dir = tempDir(cleanups, 'repo')
  sh(dir, 'init', '-q', '-b', 'main')
  sh(dir, 'config', 'user.name', 'T')
  sh(dir, 'config', 'user.email', 't@t')
  execFileSync('sh', ['-c', 'printf "one\\ntwo\\nthree\\n" > a.txt'], { cwd: dir })
  sh(dir, 'add', '.')
  sh(dir, 'commit', '-q', '-m', 'first')
  let origin: string | undefined
  if (options.origin) {
    origin = tempDir(cleanups, 'origin')
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
    sh(dir, 'remote', 'add', 'origin', origin)
    sh(dir, 'push', '-q', '-u', 'origin', 'main')
  }
  return { dir, origin }
}

// The review pop-out on dir: the space's folder, or a subagent's worktree with worker.
export function reviewOf(dir: string, options: { worker?: Partial<WorkerCheckoutDetail>; busy?: boolean; space?: SpaceDetail } = {}) {
  const files = new Map<string, string>()
  const storage = {
    read: (name: string) => files.get(name),
    write: (name: string, text: string) => void files.set(name, text),
    append: (name: string, text: string) => void files.set(name, (files.get(name) ?? '') + text),
    remove: (name: string) => void files.delete(name),
    list: () => [...files.keys()],
  } as unknown as ExtensionStorage
  const space: SpaceDetail = options.space ?? (options.worker
    ? { id: 's1', name: 'App', folders: [], checkouts: [], workerCheckouts: [{ folder: '/repo', path: dir, branch: 'main', from: 'main', worker: 'w1', name: 'FIX', state: 'review', ...options.worker }] }
    : { id: 's1', name: 'App', folders: [{ path: dir, git: true }], checkouts: [], workerCheckouts: [] })
  const chat = { id: 's1', keepsContext: true, status: options.busy ? 'running' : 'idle' } as unknown as ChatDetail
  const run: ExtensionHost['run'] = (command, args, opts) => sandboxingMachine.run(command, args, { ...opts, cwd: opts?.cwd ?? process.cwd() })
  const sent: [string, string][] = []
  const host = {
    run,
    space: () => space,
    chatStorage: () => storage,
    spaceValues: () => ({ hideWhitespace: false }),
    chats: () => [chat],
    chat: () => chat,
    refresh: () => {},
    send: (id: string, text: string) => void sent.push([id, text]),
    now: () => new Date('2026-12-23T00:00:00.000Z'),
  } as unknown as ExtensionHost
  const extension = createGitExtension()
  const context = { host, values: { cleanup: false } } as unknown as ExtensionContext
  const panel = extension.panels!.find((p) => p.id === REVIEW)!
  const draw = () => panel.render(chat, context) as Promise<ExtensionView>
  const tab = extension.panels!.find((p) => p.id === PANEL)!
  const drawTab = () => tab.render(chat, context) as Promise<ExtensionView>
  const tabShows = () => tab.shown!(chat, context)
  const act = (name: string, value?: unknown) => panel.onAction!({ name, value } as ExtensionAction, chat, context)
  const open = async () => {
    await act('open', { kind: 'worktree', path: dir })
    return draw()
  }
  return { sent, draw, drawTab, tabShows, act, open, storage: files, space, context, extension, chat }
}

export const views = (view: ExtensionView): ExtensionView[] => [
  view,
  ...('children' in view && Array.isArray(view.children) ? view.children.flatMap(views) : []),
  ...(view.type === 'section' ? (view.buttons ?? []) : []),
  ...(view.type === 'notice' ? (view.buttons ?? []) : []),
  ...(view.type === 'split' ? [...views(view.side), ...views(view.main)] : []),
]
export type Button = Extract<ExtensionView, { type: 'button' }>
export const buttons = (view: ExtensionView) => views(view).filter((v): v is Button => v.type === 'button')
export const button = (view: ExtensionView, label: string) => buttons(view).find((b) => b.label === label)
export const texts = (view: ExtensionView) => views(view).flatMap((v) => (v.type === 'text' ? [v.text] : []))
export const notices = (view: ExtensionView) => views(view).filter((v): v is Extract<ExtensionView, { type: 'notice' }> => v.type === 'notice')
export const sections = (view: ExtensionView) => views(view).filter((v): v is Extract<ExtensionView, { type: 'section' }> => v.type === 'section')
export const form = (view: ExtensionView) => views(view).find((v): v is Extract<ExtensionView, { type: 'form' }> => v.type === 'form')
// Presses a button as the user would, after its confirm.
export const press = (act: (name: string, value?: unknown) => unknown, b: Button | undefined) => {
  if (!b) throw new Error('No such button')
  return act(b.action.name, b.action.value)
}

/**
 * git as an agent of a turn runs it: Kothar's own `git status` at the turn's start may hold the index lock for a moment,
 * so a refused command is tried again, as an agent would.
 */
export function shInTurn(cwd: string, ...args: string[]): string {
  for (let tries = 0; ; tries++) {
    try {
      return execFileSync('git', ['-C', cwd, '-c', 'user.name=T', '-c', 'user.email=t@t', ...args], { encoding: 'utf8', stdio: 'pipe' })
    } catch (error) {
      if (tries >= 200 || !String(error).includes('index.lock')) throw error
    }
  }
}
