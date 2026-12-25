// A stopped merge (stopped.ts): said at the top of the review as a fact, its files marked, and no button to change it:
// the user asks the agent in the chat.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { buttons, newRepo, notices, reviewOf, sh } from './review-kit.test-helper.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

// main and theirs both change a.txt's second line; merging theirs into main stops on it.
function stoppedMerge() {
  const { dir } = newRepo(cleanups)
  sh(dir, 'switch', '-q', '-c', 'theirs')
  writeFileSync(join(dir, 'a.txt'), 'one\nTHEIRS\nthree\n')
  sh(dir, 'commit', '-q', '-am', 'theirs')
  sh(dir, 'switch', '-q', 'main')
  writeFileSync(join(dir, 'a.txt'), 'one\nOURS\nthree\n')
  sh(dir, 'commit', '-q', '-am', 'ours')
  try {
    sh(dir, 'merge', '-q', 'theirs')
  } catch {
    // Stopped on the conflict, as meant.
  }
  return dir
}

const ASK = 'Ask the agent in the chat to finish or undo it.'

it('says a merge stopped, on what, and marks the conflicted file, with no button to abort or resolve', async () => {
  const dir = stoppedMerge()
  const view = await reviewOf(dir).open()
  const [notice] = notices(view)
  expect(notice?.text).toBe(`Merging theirs into main stopped on 1 conflict. ${ASK}`)
  expect(notice?.tone).toBe('warning')
  expect(JSON.stringify(view)).toContain('"text":"conflict"')
  expect(buttons(view).some((b) => /abort|resolve|stage/i.test(b.label))).toBe(false)
})

it('says what is left once the conflicts are resolved', async () => {
  const dir = stoppedMerge()
  writeFileSync(join(dir, 'a.txt'), 'one\nBOTH\nthree\n')
  sh(dir, 'add', 'a.txt')
  const view = await reviewOf(dir).open()
  expect(notices(view)[0]).toMatchObject({ tone: 'info', text: `Merging theirs into main: conflicts resolved, not finished yet. ${ASK}` })
})

it('does not take a file that only holds marker lines for a conflict when nothing is unmerged', async () => {
  const { dir } = newRepo(cleanups)
  writeFileSync(join(dir, 'fixture.txt'), '<<<<<<< ours\na\n=======\nb\n>>>>>>> theirs\n')
  const view = await reviewOf(dir).open()
  expect(JSON.stringify(view)).not.toContain('"text":"conflict"')
  expect(notices(view)).toEqual([])
})

it('marks the files a conflicting stash pop left unmerged', async () => {
  const { dir } = newRepo(cleanups)
  writeFileSync(join(dir, 'a.txt'), 'mine\n')
  sh(dir, 'stash', '-q')
  writeFileSync(join(dir, 'a.txt'), 'theirs\n')
  sh(dir, 'commit', '-q', '-am', 'c')
  try {
    sh(dir, 'stash', 'pop', '-q')
  } catch {
    // Stopped on the conflict, as meant.
  }
  const view = await reviewOf(dir).open()
  expect(JSON.stringify(view)).toContain('"text":"conflict"')
  expect(notices(view)[0]?.text).toBe(`1 file has conflicts. ${ASK}`)
  expect(buttons(view).some((b) => /abort/i.test(b.label))).toBe(false)
})
