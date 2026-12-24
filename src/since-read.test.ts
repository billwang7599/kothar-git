// Changes since you read it (viewer-review.ts, less-noise.ts): a file ticked read that changes afterwards shows only
// what's new, so a round of fixes isn't read twice; the whole change is one click away.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { button, newRepo, press, reviewOf, sections, sh, texts, views } from './review-kit.test-helper.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

const diffText = (view: Parameters<typeof views>[0]) => views(view).flatMap((v) => (v.type === 'diff' ? [v.text] : [])).join('\n')

async function readThenChange() {
  const { dir } = newRepo(cleanups)
  writeFileSync(join(dir, 'a.txt'), 'one\nTWO\nthree\n')
  const review = reviewOf(dir)
  const first = await review.open()
  expect(diffText(first)).toContain('+TWO')
  await press(review.act, button(first, 'Mark as read'))
  // The agent's fix, after the user read the file.
  writeFileSync(join(dir, 'a.txt'), 'one\nTWO\nthree\nfour\n')
  await review.act('refresh')
  return { dir, review }
}

it('shows only what changed since the file was read, marked so', async () => {
  const { review } = await readThenChange()
  const view = await review.draw()
  const [section] = sections(view)
  expect(section!.badges?.map((b) => b.text)).toContain('changed since you read it')
  expect(texts(view)).toContain('Showing only what changed since you read it.')
  const text = diffText(view)
  expect(text).toContain('+four')
  // TWO was there when the user read it: not a change any more.
  expect(text).not.toContain('+TWO')
  expect(text).not.toContain('-two')
})

it('shows the whole change again on request, and back', async () => {
  const { review } = await readThenChange()
  await press(review.act, button(await review.draw(), 'Show whole change'))
  const whole = await review.draw()
  expect(diffText(whole)).toMatch(/-two[\s\S]*\+TWO[\s\S]*\+four/)
  expect(texts(whole)).toContain('Showing the whole change. It changed since you read it.')
  await press(review.act, button(whole, 'Show only what’s new'))
  expect(diffText(await review.draw())).not.toContain('+TWO')
})

it('reading it again clears the mark, and a later change is counted from there', async () => {
  const { dir, review } = await readThenChange()
  await press(review.act, button(await review.draw(), 'Mark as read'))
  const read = await review.draw()
  expect(sections(read)[0]!.badges?.map((b) => b.text)).not.toContain('changed since you read it')
  writeFileSync(join(dir, 'a.txt'), 'one\nTWO\nthree\nfour\nfive\n')
  await review.act('refresh')
  const text = diffText(await review.draw())
  expect(text).toContain('+five')
  expect(text).not.toContain('+four')
})

it('falls back to the whole change, with no dead Only what’s new, once git has dropped the read version (gc)', async () => {
  const { dir, review } = await readThenChange()
  // The read version is a blob no ref holds; git gc prunes it after about two weeks. Drop it as gc would.
  sh(dir, 'reflog', 'expire', '--expire=now', '--all')
  sh(dir, 'gc', '-q', '--prune=now')
  const view = await review.draw()
  expect(diffText(view)).toMatch(/-two[\s\S]*\+TWO[\s\S]*\+four/)
  expect(button(view, 'Show only what’s new')).toBeUndefined()
  expect(button(view, 'Show whole change')).toBeUndefined()
})
