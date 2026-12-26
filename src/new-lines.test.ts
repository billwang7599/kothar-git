// New files show how many lines they add, in the tab and in the review, counted as git counts them.
import { execFileSync } from 'node:child_process'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { ExtensionView } from '@kothar/extension-api'
import type { FileChange } from './numstat.ts'
import { countNewLines, COUNTED_MAX } from './new-lines.ts'
import { newRepo, reviewOf, sections, sh, texts, views } from './review-kit.test-helper.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c()
})
const rows = (view: ExtensionView) => views(view).flatMap((v) => (v.type === 'list' ? v.items : []))

it('says the lines of a change of only new files', async () => {
  const { dir } = newRepo(cleanups)
  mkdirSync(join(dir, 'n'))
  for (let i = 0; i < 3; i++) writeFileSync(join(dir, 'n', `${i}.txt`), 'l\n'.repeat(50))
  const r = reviewOf(dir)
  expect(rows(await r.drawTab())[0]!.description).toBe('3 files · +150 −0 · not committed')
  const review = await r.open()
  expect(texts(review)).toContain('3 files · +150 −0 · not committed')
  expect(sections(review)[0]!.badges).toContainEqual({ text: 'new · +50', tone: 'faint' })
})

it('counts as git does: no last line break, nothing in it, binary, a link; a folder that is its own repo stays uncounted', async () => {
  const { dir } = newRepo(cleanups)
  const files: Record<string, string | Buffer> = { 'plain.txt': 'a\nb\n', 'open.txt': 'a\nb', 'empty.txt': '', 'image.png': Buffer.from([1, 2, 0, 3]) }
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text)
  symlinkSync('plain.txt', join(dir, 'link.txt'))
  const list: FileChange[] = [...Object.keys(files), 'link.txt'].map((path) => ({ path, untracked: true, seen: '1' }))
  await countNewLines(dir, list)
  sh(dir, 'add', '-A')
  const git = execFileSync('git', ['-C', dir, 'diff', '--cached', '--numstat', 'HEAD'], { encoding: 'utf8' })
  const theirs = Object.fromEntries(git.trim().split('\n').map((l) => [l.split('\t')[2], l.split('\t')[0]]))
  expect(Object.fromEntries(list.map((f) => [f.path, f.binary ? '-' : String(f.added)]))).toEqual(theirs)
  const nested: FileChange[] = [{ path: 'docs/', untracked: true, seen: '1' }]
  mkdirSync(join(dir, 'docs'))
  await countNewLines(dir, nested)
  expect(nested[0]!.added).toBeUndefined()
})

it('says so when some are too large or too many to count', async () => {
  const { dir } = newRepo(cleanups)
  writeFileSync(join(dir, 'big.log'), 'x'.repeat(2 * 1024 * 1024))
  writeFileSync(join(dir, 'small.txt'), 'x\n')
  expect(rows(await reviewOf(dir).drawTab())[0]!.description).toBe('2 files · +1 −0 · lines of 1 new file not counted · not committed')
  const many: FileChange[] = Array.from({ length: COUNTED_MAX + 5 }, () => ({ path: 'small.txt', untracked: true, seen: '1' }))
  await countNewLines(dir, many)
  expect(many.filter((f) => f.added === undefined)).toHaveLength(5)
})
