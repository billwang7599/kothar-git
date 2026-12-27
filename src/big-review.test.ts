// A review of many files: every diff it shows takes a comment, and one written on a diff that changed meanwhile lands.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { ExtensionView } from '@kothar/extension-api'
import { newRepo, reviewOf, sh, views } from './review-kit.test-helper.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c()
})
type Diff = Extract<ExtensionView, { type: 'diff' }>
const diffs = (view: ExtensionView) => views(view).filter((v): v is Diff => v.type === 'diff')
const name = (i: number) => `f${String(i).padStart(3, '0')}.txt`
const saved = (r: ReturnType<typeof reviewOf>) => JSON.parse(r.storage.get('review-comments.json') ?? '[]') as { file: string; text: string }[]
const on = (d: Diff, text: string) => ({ start: d.text.split('\n').findIndex((l) => l.startsWith('+') && !l.startsWith('+++')), end: d.text.split('\n').findIndex((l) => l.startsWith('+') && !l.startsWith('+++')), text })

function branchOf500() {
  const { dir } = newRepo(cleanups)
  sh(dir, 'checkout', '-q', '-b', 'feat')
  for (let i = 0; i < 500; i++) writeFileSync(join(dir, name(i)), 'a\n')
  sh(dir, 'add', '.')
  sh(dir, 'commit', '-q', '-m', 'many')
  sh(dir, 'checkout', '-q', 'main')
  return dir
}

it('takes a comment on every file of a branch of 500, the first included', async () => {
  const dir = branchOf500()
  const r = reviewOf(dir)
  await r.act('open', { kind: 'branch', repo: dir, branch: 'feat' })
  const drawn = diffs(await r.draw())
  expect(drawn).toHaveLength(500)
  for (const i of [0, 50, 499]) await r.act(drawn[i]!.comment!, on(drawn[i]!, `on ${i}`))
  expect(saved(r).map((c) => [c.file, c.text])).toEqual([[name(0), 'on 0'], [name(50), 'on 50'], [name(499), 'on 499']])
})

it('keeps a diff the user is commenting on when it changes under them, and lets go of reviews left long ago', async () => {
  const dir = branchOf500()
  mkdirSync(join(dir, 'own'))
  writeFileSync(join(dir, 'own', 'a.txt'), 'one\n')
  const r = reviewOf(dir)
  const typing = diffs(await r.open())[0]!
  writeFileSync(join(dir, 'own', 'a.txt'), 'one\ntwo\n')
  await r.act('refresh')
  expect(diffs(await r.draw())[0]!.comment).not.toBe(typing.comment)
  await r.act(typing.comment!, on(typing, 'on the old text'))
  expect(saved(r)).toHaveLength(1)
  // Another review of 500 files opened and left pushes it out.
  await r.act('open', { kind: 'branch', repo: dir, branch: 'feat' })
  await r.draw()
  await r.open()
  await expect(r.act(typing.comment!, on(typing, 'too late'))).rejects.toThrow(/isn’t open any more/)
  expect(saved(r)).toHaveLength(1)
})

it('lists a worktree of more than 200 files a page at a time, and always the ones with a comment', async () => {
  const { dir } = newRepo(cleanups)
  for (let i = 0; i < 450; i++) writeFileSync(join(dir, name(i)), 'a\n')
  sh(dir, 'add', '.')
  sh(dir, 'commit', '-q', '-m', 'many')
  for (let i = 0; i < 450; i++) writeFileSync(join(dir, name(i)), 'b\n')
  const r = reviewOf(dir)
  const files = async () => views(await r.draw()).flatMap((v) => (v.type === 'list' && v.label === 'Files changed' ? v.items.map((i) => i.label) : []))
  const more = async () => views(await r.draw()).flatMap((v) => (v.type === 'button' && /^Show \d+ more/.test(v.label) ? [v] : []))
  await r.open()
  expect(await files()).toHaveLength(200)
  expect((await more()).map((b) => b.label)).toEqual(['Show 200 more of 250'])
  await r.act((await more())[0]!.action.name)
  expect(await files()).toHaveLength(400)
  expect((await more()).map((b) => b.label)).toEqual(['Show 50 more of 50'])
  await r.act((await more())[0]!.action.name)
  const all = await r.draw()
  expect(await files()).toHaveLength(450)
  expect(await more()).toEqual([])
  const last = diffs(all).find((d) => d.text.includes(`b/${name(449)}`))!
  await r.act(last.comment!, on(last, 'on the last file'))
  // Opened again from the first page, the file with a comment is there with it.
  const again = reviewOf(dir)
  again.storage.set('review-comments.json', r.storage.get('review-comments.json')!)
  const opened = await again.open()
  expect(diffs(opened)).toHaveLength(201)
  expect(diffs(opened).at(-1)!.comments).toEqual([expect.objectContaining({ text: 'on the last file' })])
})
