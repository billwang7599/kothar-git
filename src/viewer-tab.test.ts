// The Git tab's one list (viewer-tab.ts): three parts, each row named by what it is, pull requests counted apart from
// branches with none, and long lists kept short by pages and search.
import { describe, expect, it } from 'vitest'
import type { ExtensionListItem, ExtensionView } from '@kothar/extension-api'
import type { BranchPr } from './gh-extras.ts'
import type { RepoState } from './repo-state.ts'
import type { Branch, RepoStacks } from './stacks.ts'
import { ago, PAGE, REVIEW, SEARCH_MAX, tabView, type RepoPart, type TabInput } from './viewer-tab.ts'

const NOW = 2_000_000_000_000
const DAY = 86_400

const branch = (name: string, over: Partial<Branch> = {}): Branch => ({ name, tip: name, date: NOW / 1000 - 3 * DAY, subject: `Work on ${name}`, local: true, pushed: true, adds: 1, merged: false, ...over })
const stacksOf = (branches: Branch[]) => ({ byName: new Map(branches.map((b) => [b.name, b])), baseName: 'main' }) as unknown as RepoStacks
const pr = (number: number, title: string, over: Partial<BranchPr> = {}): BranchPr => ({ number, title, url: `https://x/${number}`, ...over })

const worktree = (path: string, over: Partial<RepoState> = {}, target: Partial<RepoState['target']> = {}): RepoState => ({
  target: { folder: '/repo', path, ...target },
  branch: 'b',
  committed: [],
  uncommitted: [{ path: 'a.ts', added: 2, removed: 1 }],
  ...over,
})

function input(over: Partial<TabInput> = {}, part: Partial<RepoPart> = {}): TabInput {
  return {
    worktrees: [],
    unread: 0,
    repos: [{ path: '/repo', name: 'repo', inWorktrees: new Set(), ...part }],
    comments: [],
    now: NOW,
    more: {},
    folds: {},
    ...over,
  }
}

const sections = (views: ExtensionView[]) => views.filter((v): v is Extract<ExtensionView, { type: 'section' }> => v.type === 'section')
const section = (views: ExtensionView[], title: string) => sections(views).find((s) => s.title === title)!
const items = (view: ExtensionView): ExtensionListItem[] =>
  view.type === 'list' ? view.items : 'children' in view && Array.isArray(view.children) ? view.children.flatMap(items) : []
const labels = (view: ExtensionView) => items(view).map((i) => i.label)
const allText = (views: ExtensionView[]) => JSON.stringify(views)

it('never breaks a time over two lines', () => {
  for (const ms of [60_000, 3 * 3_600_000, 4 * 86_400_000, 90 * 86_400_000]) expect(ago(NOW - ms, NOW)).toMatch(/^\d+\u00a0(min|h|days|months)\u00a0ago$/)
})

describe('the Git tab as one list', () => {
  it('names worktrees by their task, says whose they are and how far along, and opens each in the review', () => {
    const views = tabView(
      input({
        worktrees: [
          worktree('/w/own', {}, { checkout: { folder: '/repo', path: '/w/own', branch: 'b' } as never }),
          worktree('/repo'),
          worktree('/w/sub', { committed: [{ path: 'b.ts', added: 5, removed: 0 }] }, { label: 'Fix session expiry', stands: 'review' }),
        ],
      }),
      REVIEW,
    )
    const now = section(views, 'Changes being made now')
    expect(now.badges).toEqual([{ text: '3', tone: 'faint' }])
    expect(items(now).map((i) => [i.label, i.description])).toEqual([
      ['This space’s worktree', '1 file · +2 −1 · not committed'],
      ['Your folder', '1 file · +2 −1 · not committed'],
      ['Fix session expiry', 'Subagent done, waiting for you · 2 files · +7 −1 · partly committed'],
    ])
    expect(items(now)[2]).toMatchObject({ popup: REVIEW, action: { name: 'open', value: { kind: 'worktree', path: '/w/sub' } } })
  })

  it('lists one row a pull request by its title and number, newest first, and counts only pull requests', () => {
    const stacks = stacksOf([branch('feat/a'), branch('feat/b', { parent: 'feat/a' }), branch('try/x', { pushed: false }), branch('spike', { pushed: false })])
    const prs = new Map([
      ['feat/a', pr(41, 'Add a sign-in page')],
      ['feat/b', pr(42, 'Remember me', { checks: 'failing' })],
    ])
    const views = tabView(input({ listedAt: NOW - 4 * 60_000 }, { stacks, prs }), REVIEW)
    const prPart = section(views, 'Pull requests')
    expect(prPart.badges).toEqual([{ text: '2', tone: 'faint' }])
    expect(items(prPart).map((i) => [i.label, i.description, i.badges?.map((b) => b.text)])).toEqual([
      ['Remember me', '#42 · Stacked on #41 · 3\u00a0days\u00a0ago', ['checks failing']],
      ['Add a sign-in page', '#41 · Based on main · 3\u00a0days\u00a0ago', undefined],
    ])
    expect(allText(views)).toContain('Open on GitHub as of your last Fetch, 4\u00a0min\u00a0ago. Newest first.')
    // Branches with no pull request: their own part, folded, counted apart, never in the pull requests' count.
    const local = section(views, 'Not on GitHub yet')
    expect(local).toMatchObject({ open: false, badges: [{ text: '2', tone: 'faint' }] })
    expect(labels(local).sort()).toEqual(['Work on spike', 'Work on try/x'])
    expect(items(local)[0]!.description).toMatch(/^Only on this computer · Based on main · 1 commit · /)
  })

  it('keeps the default branch, merged, hidden and gone branches, and ones a listed worktree has out, out of the list', () => {
    const stacks = stacksOf([
      branch('main', { pushed: false }),
      branch('done', { merged: true }),
      branch('backup/x', { hidden: 'backup' }),
      branch('gone', { gone: true }),
      branch('kothar-subagent/w1', { pushed: false }),
      branch('real', { pushed: false }),
    ])
    const views = tabView(input({}, { stacks, inWorktrees: new Set(['main', 'kothar-subagent/w1']) }), REVIEW)
    expect(labels(section(views, 'Not on GitHub yet'))).toEqual(['Work on real'])
  })

  it('asks for a Fetch before it lists pull requests, and asks nothing of GitHub itself', () => {
    const views = tabView(input({}, { stacks: stacksOf([branch('feat/a')]) }), REVIEW)
    const prPart = section(views, 'Pull requests')
    expect(prPart.badges).toBeUndefined()
    // The tab's one Fetch button is on its title line; this says where.
    expect(prPart.children).toEqual([{ type: 'empty', text: expect.stringMatching(/^Press Fetch above/) }])
    // With some branches pushed and none with a pull request known, the part says so in its title.
    expect(section(views, 'No pull request yet')).toBeDefined()
  })

  it('stays short with 195 pull requests and 116 local branches: a page each, Show more, and a search', () => {
    const branches = [
      ...Array.from({ length: 195 }, (_, i) => branch(`feat/p${i}`)),
      ...Array.from({ length: 116 }, (_, i) => branch(`idea-${i}`, { pushed: false, date: NOW / 1000 - i * 60 })),
    ]
    const prs = new Map(Array.from({ length: 195 }, (_, i) => [`feat/p${i}`, pr(1000 + i, `Billing: step ${i}`)] as const))
    const big = input({ listedAt: NOW }, { stacks: stacksOf(branches), prs })
    let views = tabView(big, REVIEW)
    expect(views[0]).toMatchObject({ type: 'search', action: 'search' })
    expect(section(views, 'Pull requests').badges).toEqual([{ text: '195', tone: 'faint' }])
    expect(section(views, 'Not on GitHub yet').badges).toEqual([{ text: '116', tone: 'faint' }])
    expect(items(section(views, 'Pull requests'))).toHaveLength(PAGE)
    expect(items(section(views, 'Pull requests'))[0]!.label).toBe('Billing: step 194')
    expect(allText(views)).toContain(`Show ${PAGE} more of ${195 - PAGE}`)
    // A second page.
    views = tabView({ ...big, more: { prs: 1 } }, REVIEW)
    expect(items(section(views, 'Pull requests'))).toHaveLength(PAGE * 2)
    // A search opens every part and shows only what matches, every word anywhere, marked in the title.
    views = tabView({ ...big, query: 'billing 17' }, REVIEW)
    const hits = items(section(views, 'Pull requests'))
    expect(hits.map((h) => h.label)).toEqual([...Array.from({ length: 10 }, (_, i) => `Billing: step ${179 - i}`), 'Billing: step 117', 'Billing: step 17'])
    expect(hits.at(-1)!.marks).toEqual([
      [0, 7],
      [14, 16],
    ])
    expect(section(views, 'Not on GitHub yet').open).toBe(true)
    expect(allText(section(views, 'Not on GitHub yet').children)).toContain('None match “billing 17”.')
    // By number too, and a capped list for a loose search.
    expect(labels(section(tabView({ ...big, query: '#1150' }, REVIEW), 'Pull requests'))).toEqual(['Billing: step 150'])
    expect(items(section(tabView({ ...big, query: 'billing' }, REVIEW), 'Pull requests'))).toHaveLength(SEARCH_MAX)
  })

  it('says how many subagent worktrees are left to check, and shows comments waiting on a row', () => {
    const views = tabView(
      input({
        worktrees: [worktree('/w/sub', {}, { label: 'Busy state', stands: 'working' })],
        unread: 30,
        comments: [{ id: 'c1', path: '/w/sub', group: 'uncommitted', file: 'a.ts', side: 'new', start: 1, end: 1, text: 'x', at: '' } as never],
      }),
      REVIEW,
    )
    expect(allText(views)).toContain('30 more subagent worktrees not checked yet.')
    expect(allText(views)).toContain('Check 24 more')
    expect(items(section(views, 'Changes being made now'))[0]!.badges).toEqual([{ text: '1 comment waiting', tone: 'accent' }])
  })
})
