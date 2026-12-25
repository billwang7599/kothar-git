// Opening a worktree's review from the tab's row (viewer-review.ts): it opens on the diffs, read files folded, and keys
// go from one unread file to the next.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { button, newRepo, press, reviewOf, sections, views } from './review-kit.test-helper.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

it('opens straight on the diffs, with files already read folded away', async () => {
  const { dir } = newRepo(cleanups)
  writeFileSync(join(dir, 'a.txt'), 'one\nTWO\nthree\n')
  writeFileSync(join(dir, 'b.txt'), 'new\n')
  const review = reviewOf(dir)
  const first = await review.open()
  expect(views(first).filter((v) => v.type === 'diff')).toHaveLength(2)
  // a.txt read: opened again, it's folded and b.txt is still open.
  await press(review.act, button(first, 'Mark as read'))
  const again = await review.open()
  expect(sections(again).find((s) => s.title === 'a.txt')?.open).toBe(false)
  expect(sections(again).find((s) => s.title === 'b.txt')?.open).toBe(true)
})

// The menu entries' keys (Alt+J, Alt+K) run them from anywhere in the review.
it('goes to the next unread file and back by keys, skipping read ones and wrapping round', async () => {
  const { dir } = newRepo(cleanups)
  for (const f of ['a.txt', 'b.txt', 'c.txt']) writeFileSync(join(dir, f), `${f}\n`)
  const review = reviewOf(dir)
  const view = await review.open()
  const menu = views(view).find((v): v is Extract<typeof v, { type: 'menu' }> => v.type === 'menu')!
  expect(menu.items).toEqual(expect.arrayContaining([expect.objectContaining({ label: 'Next unread file', keys: 'Alt+J' }), expect.objectContaining({ label: 'Previous file', keys: 'Alt+K' })]))
  const at = async () => sections(await review.draw()).find((s) => s.goTo)?.title
  await review.act('next-unread')
  expect(await at()).toBe('a.txt')
  // b.txt read: next goes past it.
  await review.act('viewed', 'uncommitted:b.txt')
  await review.draw()
  await review.act('next-unread')
  expect(await at()).toBe('c.txt')
  await review.act('next-unread')
  expect(await at()).toBe('a.txt')
  await review.act('previous-file')
  expect(await at()).toBe('c.txt')
  await review.act('previous-file')
  expect(await at()).toBe('b.txt')
})
