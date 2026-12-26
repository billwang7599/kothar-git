// The line under a turn counts every file the turn changed, however late git answers and whatever else it's busy with:
// Kothar doesn't hold the agent back while the extension looks at the files.
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { ExtensionHost } from '@kothar/extension-api'
import { until } from '@kothar/core/test-wait'
import { AT_ONCE } from './gate.ts'
import { newRepo, reviewOf, sh } from './review-kit.test-helper.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c()
})

// A turn whose git calls wait until release(), as on a busy computer: started, then the agent's work, then its end.
function turnIn(dir: string) {
  const r = reviewOf(dir)
  const host = r.context.host as { -readonly [K in keyof ExtensionHost]: ExtensionHost[K] }
  const run = host.run
  const asked: string[][] = []
  let release = () => {}
  let held: Promise<void> | undefined
  host.run = async (command, args, options) => {
    asked.push(args)
    await held
    return run(command, args, options)
  }
  const notes: string[] = []
  host.note = ((_id: string, text: string) => void notes.push(text)) as never
  const turn = async (work: () => void) => {
    held = new Promise((done) => (release = done))
    const started = r.extension.onTurnStarted!({ chat: r.chat } as never, r.context)
    work()
    release()
    held = undefined
    await started
    await r.extension.onTurnCompleted!({ chat: r.chat } as never, r.context)
    return notes.splice(0)
  }
  return { ...r, turn, asked, hold: () => void (held = new Promise((done) => (release = done))), release: () => release() }
}
// A repo whose files were last touched well before any turn.
function oldRepo() {
  const { dir } = newRepo(cleanups)
  mkdirSync(join(dir, 'docs'))
  for (const f of ['b.txt', 'c.txt', 'docs/d.txt', 'mine.txt']) writeFileSync(join(dir, f), 'x\n')
  sh(dir, 'add', '.')
  sh(dir, 'commit', '-q', '-m', 'more')
  return dir
}
// Past the tick the file times are allowed to lag by.
const apart = async () => {
  const from = Date.now()
  await until(() => Date.now() - from > 60, { tries: 500 })
}

it('counts what the agent changed before git answered: edits, new files, deletions and a commit', async () => {
  const dir = oldRepo()
  // The user's own unfinished work isn't the turn's.
  writeFileSync(join(dir, 'mine.txt'), 'my change\n')
  writeFileSync(join(dir, 'my new.txt'), 'mine too\n')
  await apart()
  const t = turnIn(dir)
  const notes = await t.turn(() => {
    writeFileSync(join(dir, 'a.txt'), 'changed\n')
    writeFileSync(join(dir, 'héllo 日本.txt'), 'new\n')
    rmSync(join(dir, 'docs'), { recursive: true })
    writeFileSync(join(dir, 'b.txt'), 'committed\n')
    sh(dir, 'commit', '-q', '-m', 'b', 'b.txt')
  })
  expect(notes).toEqual(['4 files changed on main'])
})

it('counts another edit to a file that was already new or changed, and nothing when nothing changed', async () => {
  const dir = oldRepo()
  writeFileSync(join(dir, 'mine.txt'), 'my change\n')
  writeFileSync(join(dir, 'new.txt'), 'one\n')
  await apart()
  const t = turnIn(dir)
  expect(await t.turn(() => {})).toEqual([])
  await apart()
  expect(await t.turn(() => appendFileSync(join(dir, 'new.txt'), 'two\n'))).toEqual(['1 file changed on main'])
  await apart()
  // The same count of lines, other words.
  expect(await t.turn(() => writeFileSync(join(dir, 'mine.txt'), 'other text\n'))).toEqual(['1 file changed on main'])
})

it('asks git about the files before anything else that waits', async () => {
  const dir = oldRepo()
  for (let i = 0; i < AT_ONCE * 3; i++) writeFileSync(join(dir, `n${i}.txt`), 'x\n')
  const t = turnIn(dir)
  await t.open()
  t.asked.length = 0
  // A review being drawn fills every place and queues more behind it.
  writeFileSync(join(dir, 'a.txt'), 'changed\n')
  await t.act('refresh')
  t.hold()
  const drawing = t.draw()
  await until(() => t.asked.length > 0, { tries: 500 })
  const before = t.asked.length
  const started = t.extension.onTurnStarted!({ chat: t.chat } as never, t.context)
  t.release()
  await Promise.all([drawing, started])
  const next = t.asked.slice(before, before + 2 + AT_ONCE).map((args) => args.join(' '))
  expect(next.some((a) => a.includes('ls-files -z --others'))).toBe(true)
})
