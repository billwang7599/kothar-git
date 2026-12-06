import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { ExtensionListItem, ExtensionView } from '@kothar/extension-api'
import { sandboxingMachine } from '@kothar/core/test-machine'
import { anchorOf, diffRows } from './review.ts'
import { checkoutOverview } from './checkout-review.ts'
import { checkoutHead, diffOf, filesOf, parseNumstat, repoState, type RepoState } from './index.ts'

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
const items = (view: ExtensionView | ExtensionView[]): ExtensionListItem[] =>
  Array.isArray(view) ? view.flatMap(items) : view.type === 'list' ? view.items : 'children' in view && Array.isArray(view.children) ? view.children.flatMap(items) : []
// A checkout's review, on its Overview.
const overview = (state: RepoState) =>
  checkoutOverview({
    path: state.target.path,
    tab: 'overview',
    rows: filesOf(state),
    more: 0,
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
  })

it('reads numstat -z, renames included, and plain numstat', () => {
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

it('finds a rename, shows it as "a → b", diffs it with both paths, and anchors comments in the new lines', async () => {
  const dir = repo()
  sh(dir, 'mv', 'old name.txt', 'new name.txt')
  writeFileSync(join(dir, 'new name.txt'), Array.from({ length: 20 }, (_, i) => `line ${i === 4 ? 'FIVE' : i + 1}`).join('\n') + '\n')
  const state = await repoState(run, target(dir))
  expect(state.uncommitted).toEqual([expect.objectContaining({ path: 'new name.txt', from: 'old name.txt', added: 1, removed: 1 })])
  const row = items(overview(state))[0]!
  expect(row.label).toBe('old name.txt → new name.txt')
  expect(row.key).toBe('uncommitted:new name.txt')
  const diff = await diffOf(run, state, 'uncommitted', 'new name.txt')
  expect(diff).toContain('rename from old name.txt')
  expect(diff).toContain('+line FIVE')
  const rows = diffRows(diff)
  const at = rows.findIndex((r) => r.text === '+line FIVE')
  expect(anchorOf(rows, at, at)).toMatchObject({ from: { new: 5 }, quote: '+line FIVE' })
})

it('marks a file staged, or partly staged, on its row, with no hover text, and leaves the rest alone', async () => {
  const dir = repo()
  writeFileSync(join(dir, 'a.txt'), 'ONE\n')
  writeFileSync(join(dir, 'b.txt'), 'BEE\n')
  sh(dir, 'add', 'a.txt', 'b.txt')
  writeFileSync(join(dir, 'b.txt'), 'BEE!\n')
  writeFileSync(join(dir, 'old name.txt'), 'changed\n')
  const state = await repoState(run, target(dir))
  const staged = Object.fromEntries(state.uncommitted.map((f) => [f.path, f.staged]))
  expect(staged).toEqual({ 'a.txt': 'all', 'b.txt': 'part', 'old name.txt': undefined })
  const rows = items(overview(state))
  const row = (path: string) => rows.find((r) => r.label === path)!
  expect(row('a.txt').badges).toEqual([{ text: 'not committed', tone: 'muted' }, { text: 'staged', tone: 'faint' }])
  expect(row('b.txt').badges).toEqual([{ text: 'not committed', tone: 'muted' }, { text: 'partly staged', tone: 'faint' }])
  expect(row('old name.txt').badges).toEqual([{ text: 'not committed', tone: 'muted' }])
  // A row opens its diff: it says what it is, not what a click does.
  for (const path of ['a.txt', 'b.txt', 'old name.txt']) expect(row(path).hint).toBeUndefined()
})

it('says "not pushed" only for a branch with commits in a repo with a remote', async () => {
  // The status line's words, after the counts.
  const header = async (dir: string) => {
    const row = checkoutHead(await repoState(run, target(dir)))[1]!
    const line = row.type === 'row' ? row.children.find((v) => v.type === 'text') : undefined
    return line?.type === 'text' ? line.text.split(' · ') : []
  }
  const dir = repo()
  sh(dir, 'checkout', '-q', '-b', 'work')
  writeFileSync(join(dir, 'a.txt'), 'two\n')
  sh(dir, 'commit', '-q', '-am', 'second')
  expect(await header(dir)).not.toContain('not pushed')
  sh(dir, 'remote', 'add', 'origin', 'https://example.invalid/r.git')
  expect(await header(dir)).toContain('not pushed')
  sh(dir, 'checkout', '-q', '-b', 'empty', 'main')
  expect(await header(dir)).not.toContain('not pushed')
})
