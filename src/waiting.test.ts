// Comments waiting to be sent outlive the place they were written: a worktree that's removed, a chat that moved into its
// own, a commit amended away. Each is still counted, readable, deletable and sent, those saved by Git 1.1.0 too.
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ExtensionListItem, ExtensionView, SpaceDetail } from '@kothar/extension-api'
import { button, buttons, newRepo, notices, press, reviewOf, sh, texts, views } from './review-kit.test-helper.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c()
})

const FILE = 'review-comments.json'
type Diff = Extract<ExtensionView, { type: 'diff' }>
type Review = ReturnType<typeof reviewOf>
const diffs = (view: ExtensionView) => views(view).filter((v): v is Diff => v.type === 'diff')
const rows = (view: ExtensionView): ExtensionListItem[] => views(view).flatMap((v) => (v.type === 'list' ? v.items : []))
const row = (view: ExtensionView, label: string) => rows(view).find((r) => r.label === label)
const header = (view: ExtensionView) => (view.type === 'stack' ? (view.header ?? []) : []).map((b) => b.label)
async function comment(r: Review, view: ExtensionView, line: string, text: string) {
  const diff = diffs(view).find((d) => d.text.split('\n').includes(line))!
  const at = diff.text.split('\n').indexOf(line)
  await r.act(diff.comment!, { start: at, end: at, text })
}
// A repo and a worktree of it, with one uncommitted change there.
function withWorktree() {
  const { dir } = newRepo(cleanups)
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'kothar-git-wt-')))
  cleanups.push(() => rmSync(parent, { recursive: true, force: true }))
  const tree = join(parent, 'app')
  sh(dir, 'worktree', 'add', '-q', '-b', 'work', tree)
  writeFileSync(join(tree, 'a.txt'), 'one\nTWO\nthree\n')
  return { dir, tree, remove: () => sh(dir, 'worktree', 'remove', '--force', tree) }
}
const spaceOf = (over: Partial<SpaceDetail>): SpaceDetail => ({ id: 's1', name: 'App', workDir: '/nowhere', folders: [], checkouts: [], workerCheckouts: [], ...over }) as SpaceDetail
// A comment exactly as Git 1.1.0 saved it (made with its released build), on `path`.
const released = (path: string, over: object = {}) => ({
  id: 'cmjml5rk0a1b2', path, group: 'uncommitted', file: 'a.txt', side: 'new', from: { new: 2 }, to: { new: 2 }, start: 2, end: 2, quote: '+TWO', text: 'Lower case, please', at: '2026-12-23T00:00:00.000Z', ...over,
})

describe('a comment on a worktree that is gone', () => {
  it('is counted, says so plainly, can be deleted and brought back, and is sent without naming a folder to work in', async () => {
    const { dir, tree, remove } = withWorktree()
    const space = spaceOf({ folders: [{ path: dir, git: true }], workerCheckouts: [{ folder: dir, path: tree, branch: 'work', from: 'main', worker: 'w1', name: 'Fix login', state: 'review' }] })
    const r = reviewOf(tree, { space })
    await comment(r, await r.open(), '+TWO', 'Lower case, please')
    remove()
    space.workerCheckouts = []

    const tab = await r.drawTab()
    expect(header(tab)).toContain('Send 1 comment')
    expect(row(tab, 'Lower case, please')).toMatchObject({ description: 'a.txt, line 2 · The worktree of “Fix login” is gone' })
    expect(row(tab, 'Lower case, please')).not.toHaveProperty('action')
    // The review still open on it says it's gone, with the comment and Send.
    const review = await r.draw()
    expect(views(review)).toContainEqual(expect.objectContaining({ type: 'empty', title: 'This worktree is gone' }))
    expect(row(review, 'Lower case, please')).toBeDefined()

    const before = r.storage.get(FILE)
    const remove_ = row(tab, 'Lower case, please')!.button!
    await r.act(remove_.action.name, remove_.action.value)
    expect(r.storage.has(FILE)).toBe(false)
    const after = await r.drawTab()
    expect(notices(after).map((n) => n.text)).toEqual(['Comment deleted.'])
    await press(r.act, notices(after)[0]!.buttons![0] as never)
    expect(r.storage.get(FILE)).toBe(before)
    expect(notices(await r.drawTab())).toEqual([])

    await press(r.act, button(review, 'Send 1 comment'))
    expect(r.sent).toHaveLength(1)
    expect(r.sent[0]![1]).toContain(`Subagent "Fix login"'s worktree of ${dir} that's gone (it was at ${tree}).`)
    expect(r.sent[0]![1]).toContain('Lower case, please')
    expect(r.storage.has(FILE)).toBe(false)
  })

  it('comes back when Git 1.1.0 saved it, beside one on the worktree there now', async () => {
    const { dir } = newRepo(cleanups)
    writeFileSync(join(dir, 'a.txt'), 'one\nTWO\nthree\n')
    const r = reviewOf(dir)
    const saved = JSON.stringify([released('/gone/work/app'), released(dir, { id: 'cmjml5rk0zzzz', text: 'On your folder' })], null, 2) + '\n'
    r.storage.set(FILE, saved)
    const tab = await r.drawTab()
    expect(header(tab)).toContain('Send 2 comments')
    expect(row(tab, 'Lower case, please')).toMatchObject({ description: 'a.txt, line 2 · Its worktree is gone' })
    expect(row(tab, 'On your folder')).toBeUndefined()
    const review = await r.open()
    expect(diffs(review)[0]!.comments).toEqual([expect.objectContaining({ id: 'cmjml5rk0zzzz', text: 'On your folder' })])
    expect(texts(review)).toContain('1 here and 1 on other changes. Send gives them all to the agent in one message.')
    // Looking changes nothing in the file.
    expect(r.storage.get(FILE)).toBe(saved)
    await press(r.act, button(review, 'Send 2 comments'))
    expect(r.sent[0]![1]).toContain('all 2 of these review comments')
    expect(JSON.parse(r.storage.get('review-sent.jsonl')!).comments).toEqual(JSON.parse(saved))
  })

  it('keeps the tab there when it was the last thing in it', () => {
    const r = reviewOf('/gone', { space: spaceOf({}) })
    expect(r.tabShows()).toBe(false)
    r.storage.set(FILE, JSON.stringify([released('/gone/work/app')]))
    expect(r.tabShows()).toBe(true)
  })
})

it('says it of one comment, here or on other changes', async () => {
  const { dir } = newRepo(cleanups)
  writeFileSync(join(dir, 'a.txt'), 'one\nTWO\nthree\n')
  const here = reviewOf(dir)
  here.storage.set(FILE, JSON.stringify([released(dir)]))
  expect(texts(await here.open())).toContain('Send gives it to the agent.')
  const elsewhere = reviewOf(dir)
  elsewhere.storage.set(FILE, JSON.stringify([released('/gone/work/app')]))
  expect(texts(await elsewhere.open())).toContain('It’s on other changes. Send gives it to the agent.')
})

it("a comment on a branch follows its repo into the space's own worktree", async () => {
  const { dir, tree } = withWorktree()
  sh(dir, 'checkout', '-q', '-b', 'feat')
  writeFileSync(join(dir, 'b.txt'), 'bee\n')
  sh(dir, 'add', '.')
  sh(dir, 'commit', '-q', '-m', 'Add b')
  sh(dir, 'checkout', '-q', 'main')
  const space = spaceOf({ folders: [{ path: dir, git: true }] })
  const r = reviewOf(dir, { space })
  await r.act('open', { kind: 'branch', repo: dir, branch: 'feat' })
  await comment(r, await r.draw(), '+bee', 'Buzz')
  space.checkouts = [{ folder: dir, path: tree, branch: 'work', from: 'main' }]
  expect(diffs(await r.draw())[0]!.comments).toEqual([expect.objectContaining({ text: 'Buzz' })])
  const listed = rows(await r.drawTab()).find((x) => (x.action?.value as { branch?: string })?.branch === 'feat')
  expect(listed?.badges).toEqual([{ text: '1 comment waiting', tone: 'accent' }])
  // The branch deleted, the comment says so.
  sh(dir, 'branch', '-D', 'feat')
  expect(row(await r.drawTab(), 'Buzz')?.description).toBe('b.txt, line 1 · Its branch, feat, is gone')
})

describe('a comment the review has no diff for', () => {
  it('is listed when the change was undone and nothing else is left', async () => {
    const { dir } = newRepo(cleanups)
    writeFileSync(join(dir, 'a.txt'), 'one\nTWO\nthree\n')
    const r = reviewOf(dir)
    await comment(r, await r.open(), '+TWO', 'Lower case, please')
    sh(dir, 'checkout', '--', 'a.txt')
    // A new review, as after a restart: the tab lists it too, since the folder has no row of its own now.
    const again = reviewOf(dir)
    again.storage.set(FILE, r.storage.get(FILE)!)
    expect(row(await again.open(), 'Lower case, please')).toMatchObject({ description: 'a.txt, line 2' })
    expect(row(await again.drawTab(), 'Lower case, please')).toMatchObject({ action: { name: 'open', value: { kind: 'worktree', path: dir } } })
  })

  it('is listed when its commit was amended away', async () => {
    const { dir } = newRepo(cleanups)
    sh(dir, 'checkout', '-q', '-b', 'work')
    writeFileSync(join(dir, 'a.txt'), 'one\nTWO\nthree\n')
    sh(dir, 'commit', '-q', '-am', 'Shout')
    const r = reviewOf(dir)
    await r.open()
    await r.act('view', 'commits')
    await comment(r, await r.draw(), '+TWO', 'Lower case, please')
    expect(diffs(await r.draw())[0]!.comments).toHaveLength(1)
    sh(dir, 'commit', '-q', '--amend', '-m', 'Shout louder')
    await r.act('refresh')
    expect(row(await r.draw(), 'Lower case, please')).toMatchObject({ description: 'a.txt, line 2' })
  })
})

it('a comments file that can’t be read is kept beside the new one, never written over', async () => {
  const { dir } = newRepo(cleanups)
  writeFileSync(join(dir, 'a.txt'), 'one\nTWO\nthree\n')
  const r = reviewOf(dir)
  const cut = JSON.stringify([released(dir)]).slice(0, -20)
  r.storage.set(FILE, cut)
  await comment(r, await r.open(), '+TWO', 'New one')
  expect(JSON.parse(r.storage.get(FILE)!)).toEqual([expect.objectContaining({ text: 'New one' })])
  expect(r.storage.get('review-comments-damaged.json')).toBe(cut)
  // One odd entry among good ones: the good ones are read, and the file as it was is kept too.
  const odd = JSON.stringify([released(dir), { text: 'half a comment' }])
  r.storage.set(FILE, odd)
  await r.act('uncomment', released(dir).id)
  expect(r.storage.get('review-comments-damaged-2.json')).toBe(odd)
  expect(r.storage.get('review-comments-damaged.json')).toBe(cut)
  expect(buttons(await r.drawTab()).length).toBeGreaterThanOrEqual(0)
})
