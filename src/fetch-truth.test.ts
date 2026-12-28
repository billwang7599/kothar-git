// The tab says what a Fetch really got: why pull requests are missing, how old the ones it still shows are, and that a
// repo isn't on GitHub.
import { execFileSync } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
import type { ExtensionHost, ExtensionStorage } from '@kothar/extension-api'
import { createRemote, fetchNotice, ghError } from './remote.ts'
import type { Target } from './repo-state.ts'
import { tabView, type RepoPart, type TabInput } from './viewer-tab.ts'
import { newRepo } from './review-kit.test-helper.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c()
})

// Kothar's own words for a command that isn't there (missingCommand in its machine.ts).
const NO_GH = "Kothar couldn't find gh. It may have been uninstalled or moved: install it again, then try once more."
const PR = { number: 7, title: 'Fix it', headRefName: 'feat/fix', url: 'https://github.com/o/r/pull/7' }
type Answer = { code: number | null; stdout: string; stderr: string }
const listed: Answer = { code: 0, stdout: JSON.stringify([PR]), stderr: '' }
const failed = (stderr: string): Answer => ({ code: 1, stdout: '', stderr })

// A repo's Fetch with gh answering as told; origin: a bare repo on disk, or one that can't be reached.
function fetching(options: { origin?: boolean; saved?: string } = {}) {
  const { dir } = newRepo(cleanups, { origin: options.origin ?? true })
  const files = new Map<string, string>(options.saved ? [['remote.json', options.saved.replaceAll('DIR', dir)]] : [])
  const storage = { read: (name: string) => files.get(name), write: (name: string, text: string) => void files.set(name, text) } as unknown as ExtensionStorage
  const clock = { now: 1_000_000_000 }
  const state = { gh: listed as Answer | Error }
  const run = async (command: string, args: string[]) => {
    if (command === 'gh') {
      if (state.gh instanceof Error) throw state.gh
      return args[1] === 'list' ? state.gh : { code: 1, stdout: '', stderr: 'no pull requests found' }
    }
    try {
      return { code: 0, stdout: execFileSync(command, args, { encoding: 'utf8', stdio: 'pipe' }), stderr: '' }
    } catch (error) {
      return { code: 1, stdout: '', stderr: String((error as { stderr?: unknown }).stderr ?? error) }
    }
  }
  const host = { storage, run } as unknown as ExtensionHost
  const remote = createRemote(() => clock.now)
  const target = { folder: dir, path: dir } as Target
  const fetch = async (gh: Answer | Error) => {
    state.gh = gh
    await remote.fetchAll(host, 's1', [target], async () => 'main')
  }
  const tab = () => {
    const prs = remote.openPrs(host, dir)
    const listedAt = remote.openAt(host, [dir])
    const part: RepoPart = { path: dir, name: 'repo', inWorktrees: new Set(), ...(prs && { prs }), ...(remote.offGitHub(host, dir) && { offGitHub: true }) }
    const input: TabInput = { worktrees: [], unread: 0, repos: [part], comments: [], now: clock.now, more: {}, folds: {}, ...(listedAt !== undefined && { listedAt }), ...(remote.errorOf('s1') && { fetchFailed: true }) }
    return JSON.stringify(tabView(input, 'review')).replaceAll('\u00a0', ' ')
  }
  return { dir, clock, remote, host, fetch, tab, error: () => remote.errorOf('s1'), at: () => remote.fetchedAt(host, [dir]) }
}

describe('without gh', () => {
  const words = 'Pull requests need GitHub’s gh command, which isn’t installed. Get it from cli.github.com, then fetch again.'

  it('says gh isn’t installed and where to get it, from Kothar’s words for it and from Node’s', async () => {
    expect(ghError(NO_GH)).toBe(words)
    expect(ghError('spawn gh ENOENT')).toBe(words)
    const t = fetching()
    await t.fetch(new Error(NO_GH))
    expect(t.error()).toBe(words)
    expect(fetchNotice(t.error())).toEqual([
      expect.objectContaining({ tone: 'error', text: words, buttons: [expect.objectContaining({ label: 'Try again' }), { type: 'link', text: 'Get gh', url: 'https://cli.github.com' }] }),
    ])
    // Not "Press Fetch", which was just pressed.
    expect(t.tab()).toContain('Open pull requests show here once a Fetch reaches GitHub.')
    expect(t.tab()).not.toContain('Press Fetch')
    expect(fetchNotice('Fetch failed.')[0]).toMatchObject({ buttons: [{ label: 'Try again' }] })
  })
})

describe('how old the pull requests are', () => {
  it('keeps the age of the ones it shows when gh fails, and starts over once it works', async () => {
    const t = fetching()
    await t.fetch(listed)
    expect(t.tab()).toContain('Open on GitHub as of your last Fetch, just now.')
    t.clock.now += 3 * 3_600_000
    await t.fetch(new Error(NO_GH))
    expect(t.tab()).toContain('Fix it')
    expect(t.tab()).toContain('Open on GitHub when it last answered, 3 h ago.')
    expect(t.tab()).not.toContain('just now')
    // git's own fetch worked, which is what the Fetch button's tooltip says.
    expect(t.at()).toBe(t.clock.now)
    t.clock.now += 3_600_000
    await t.fetch(failed('error connecting to api.github.com'))
    expect(t.tab()).toContain('when it last answered, 4 h ago.')
    await t.fetch(listed)
    expect(t.tab()).toContain('as of your last Fetch, just now.')
  })

  it('reads what Git 1.1.1 saved, which kept one time for both', async () => {
    const t = fetching({ saved: JSON.stringify({ DIR: { at: 1_000_000_000 - 2 * 3_600_000, prs: {}, open: { 'feat/fix': { number: 7, title: 'Fix it', url: '' } } } }) })
    expect(t.tab()).toContain('as of your last Fetch, 2 h ago.')
    await t.fetch(new Error(NO_GH))
    expect(t.tab()).toContain('when it last answered, 2 h ago.')
  })

  it('doesn’t count a git fetch that failed as one', async () => {
    const t = fetching()
    execFileSync('git', ['-C', t.dir, 'remote', 'set-url', 'origin', `${t.dir}/nowhere`])
    await t.fetch(failed('error connecting to api.github.com'))
    expect(t.at()).toBeUndefined()
    expect(t.error()).toBeDefined()
  })
})

describe('a repo that isn’t on GitHub', () => {
  const says = 'This repo isn’t on GitHub, so there are no pull requests to show.'

  it('says so after a Fetch, not to press Fetch', async () => {
    const t = fetching()
    expect(t.tab()).toContain('Press Fetch above')
    await t.fetch(failed('none of the git remotes configured for this repository point to a known GitHub host.'))
    expect(t.error()).toBeUndefined()
    expect(t.tab()).toContain(says)
    expect(t.tab()).not.toContain('Press Fetch')
    // Put on GitHub later, the next Fetch lists its pull requests.
    await t.fetch(listed)
    expect(t.tab()).toContain('Fix it')
    expect(t.tab()).not.toContain(says)
  })

  it('never asks for gh or a sign-in for a repo with no remote', async () => {
    for (const gh of [new Error(NO_GH), failed('To get started with GitHub CLI, please run:  gh auth login')]) {
      const t = fetching({ origin: false })
      await t.fetch(gh)
      expect(t.error()).toBeUndefined()
      expect(t.tab()).toContain(says)
    }
  })

  it('leaves Press Fetch while another repo of the space was never fetched', () => {
    const part = (path: string, over: Partial<RepoPart>): RepoPart => ({ path, name: path, inWorktrees: new Set(), ...over })
    const input = (repos: RepoPart[]): TabInput => ({ worktrees: [], unread: 0, repos, comments: [], now: 0, more: {}, folds: {} })
    expect(JSON.stringify(tabView(input([part('/a', { offGitHub: true }), part('/b', {})]), 'review'))).toContain('Press Fetch above')
    expect(JSON.stringify(tabView(input([part('/a', { offGitHub: true }), part('/b', { offGitHub: true })]), 'review'))).toContain('These repos aren’t on GitHub')
  })
})
