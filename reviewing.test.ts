import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { ExtensionListItem, ExtensionView } from '@kothar/extension-api'
import { sandboxingMachine } from '@kothar/core/test-machine'
import { anchorOf, diffRows } from './review.ts'
import { diffOf, parseNumstat, repoState, repoView } from './index.ts'

// R15, reviewing an agent's changes: renames found and shown "a → b", staged files marked, and "Not pushed" only where
// pushing means something.

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=T', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' })

function repo() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kothar-git-r15-')))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  sh(dir, 'init', '-q', '-b', 'main')
  const body = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n') + '\n'
  writeFileSync(join(dir, 'old name.txt'), body)
  writeFileSync(join(dir, 'a.txt'), 'one\n')
  writeFileSync(join(dir, 'b.txt'), 'bee\n')
  sh(dir, 'add', '.')
  sh(dir, 'commit', '-q', '-m', 'first')
  return dir
}

const run: Parameters<typeof repoState>[0] = (command, args, options) => sandboxingMachine.run(command, args, { ...options, cwd: options?.cwd ?? process.cwd() })
const target = (dir: string) => ({ folder: dir, path: dir })
const items = (view: ExtensionView): ExtensionListItem[] =>
  view.type === 'list' ? view.items : 'children' in view && Array.isArray(view.children) ? view.children.flatMap(items) : []

it('reads numstat -z, renames included, and plain numstat as before', () => {
  expect(parseNumstat('1\t2\ta.txt\n-\t-\tlogo.png\n')).toEqual([
    { path: 'a.txt', added: 1, removed: 2 },
    { path: 'logo.png', binary: true },
  ])
  expect(parseNumstat('1\t2\ta.txt\x003\t0\t\x00old\tname.txt\x00new name.txt\x00-\t-\tlogo.png\x00')).toEqual([
    { path: 'a.txt', added: 1, removed: 2 },
    { path: 'new name.txt', from: 'old\tname.txt', added: 3, removed: 0 },
    { path: 'logo.png', binary: true },
  ])
})

it('finds a rename, shows it as "a → b", and diffs it with both paths', async () => {
  const dir = repo()
  sh(dir, 'mv', 'old name.txt', 'new name.txt')
  writeFileSync(join(dir, 'new name.txt'), Array.from({ length: 20 }, (_, i) => `line ${i === 4 ? 'FIVE' : i + 1}`).join('\n') + '\n')
  const state = await repoState(run, target(dir))
  expect(state.uncommitted).toEqual([expect.objectContaining({ path: 'new name.txt', from: 'old name.txt', added: 1, removed: 1 })])
  const row = items(repoView(state, undefined, undefined, { popup: true }))[0]!
  expect(row.label).toBe('old name.txt → new name.txt')
  expect(row.key).toBe('uncommitted:new name.txt')
  const diff = await diffOf(run, state, 'uncommitted', 'new name.txt')
  expect(diff).toContain('rename from old name.txt')
  expect(diff).toContain('+line FIVE')
  // A comment's anchor is in the new file's lines, however many header lines the rename adds.
  const rows = diffRows(diff)
  const at = rows.findIndex((r) => r.text === '+line FIVE')
  expect(anchorOf(rows, at, at)).toMatchObject({ from: { new: 5 }, quote: '+line FIVE' })
})

it('marks a staged file, and a partly staged one, and leaves the rest alone', async () => {
  const dir = repo()
  writeFileSync(join(dir, 'a.txt'), 'ONE\n')
  writeFileSync(join(dir, 'b.txt'), 'BEE\n')
  sh(dir, 'add', 'a.txt', 'b.txt')
  writeFileSync(join(dir, 'b.txt'), 'BEE!\n')
  writeFileSync(join(dir, 'old name.txt'), 'changed\n')
  const state = await repoState(run, target(dir))
  const staged = Object.fromEntries(state.uncommitted.map((f) => [f.path, f.staged]))
  expect(staged).toEqual({ 'a.txt': 'all', 'b.txt': 'part', 'old name.txt': undefined })
  const rows = items(repoView(state, undefined, undefined, { popup: true }))
  const badges = (path: string) => rows.find((r) => r.label === path)!.badges?.map((b) => b.text)
  expect(badges('a.txt')).toEqual(['staged'])
  expect(badges('b.txt')).toEqual(['partly staged'])
  expect(badges('old name.txt')).toBeUndefined()
})

it('says "Not pushed" only for a branch with commits in a repo with a remote', async () => {
  const header = async (dir: string) => {
    const view = repoView(await repoState(run, target(dir)))
    return view.type === 'section' ? (view.badges ?? []).map((b) => b.text) : []
  }
  const dir = repo()
  sh(dir, 'checkout', '-q', '-b', 'work')
  writeFileSync(join(dir, 'a.txt'), 'two\n')
  sh(dir, 'commit', '-q', '-am', 'second')
  // No remote: nowhere to push.
  expect(await header(dir)).not.toContain('Not pushed')
  sh(dir, 'remote', 'add', 'origin', 'https://example.invalid/r.git')
  expect(await header(dir)).toContain('Not pushed')
  // A branch with nothing its base lacks has nothing to push.
  sh(dir, 'checkout', '-q', '-b', 'empty', 'main')
  expect(await header(dir)).not.toContain('Not pushed')
})
