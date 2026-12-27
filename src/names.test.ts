// File names in any language, and with odd characters, read as they are wherever a file shows.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { pathOfPart } from './branch-reads.ts'
import { newRepo, reviewOf, sections, sh, views } from './review-kit.test-helper.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c()
})
const NAMES = ['héllo 日本.txt', 'say "hi".txt', 'tab\there.txt']

// The user's own git config can leave out the a/ and b/ a diff names its files by.
it.each([[], ['diff.noprefix'], ['diff.mnemonicPrefix']])('shows them in every view of a branch and a worktree (%s)', async (...config) => {
  const { dir } = newRepo(cleanups)
  for (const key of config) sh(dir, 'config', key, 'true')
  sh(dir, 'checkout', '-q', '-b', 'feat')
  for (const name of NAMES) writeFileSync(join(dir, name), 'x\n')
  sh(dir, 'add', '.')
  sh(dir, 'commit', '-q', '-m', 'names')
  sh(dir, 'checkout', '-q', 'main')
  const r = reviewOf(dir)
  const shown = async () => sections(await r.draw()).filter((s) => views(s).some((v) => v.type === 'diff')).map((s) => s.title).sort()
  await r.act('open', { kind: 'branch', repo: dir, branch: 'feat' })
  expect(await shown()).toEqual([...NAMES].sort())
  await r.act('view', 'commits')
  expect(await shown()).toEqual([...NAMES].sort())
  for (const name of NAMES) writeFileSync(join(dir, name), 'x\n')
  sh(dir, 'add', NAMES[0]!)
  await r.open()
  expect(await shown()).toEqual([...NAMES].sort())
})

it('reads a quoted name with no lines under it, and control characters', () => {
  expect(pathOfPart('diff --git "a/say \\"hi\\".png" "b/say \\"hi\\".png"\nBinary files differ\n')).toBe('say "hi".png')
  expect(pathOfPart('diff --git "a/x\\001y" "b/x\\001y"\n--- /dev/null\n+++ "b/x\\001y"\n@@ -0,0 +1 @@\n+x\n')).toBe('x\x01y')
})
