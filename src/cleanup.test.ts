import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { until as waitUntil } from '@kothar/core/test-wait'
import type { Checkout, ExtensionHost } from '@kothar/extension-api'
import { createFakeAdapter, type FakeStep } from '@kothar/core/fake'
import { startCore } from '@kothar/core/main'
import type { Machine, SessionOptions } from '@kothar/core/shared'
import { sandboxingMachine } from '@kothar/core/test-machine'
import { cleanupCheckout, cleanupStrayWorktrees, cleanupSubagentCopies } from './cleanup.ts'
import { createGitExtension } from './index.ts'

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

type Answer = string | { code: number | null; stdout?: string }

// Plays back scripted git and gh output. Keys are the command without git's `-C <dir>`; a git command with no answer
// fails, except removing a worktree or a branch, which succeed.
function fakeRun(answers: Record<string, Answer>) {
  const calls: string[] = []
  const run: ExtensionHost['run'] = async (command, args) => {
    const [dir, rest] = command === 'git' && args[0] === '-C' ? [args[1], args.slice(2)] : ['', args]
    const key = [command, ...rest].join(' ')
    calls.push(dir ? `${dir}: ${key}` : key)
    const removing = /^git (worktree remove|branch -D|update-ref -d|config --remove-section)/.test(key)
    const answer = answers[key] ?? (removing ? '' : { code: 1 })
    return typeof answer === 'string'
      ? { code: 0, stdout: answer, stderr: '' }
      : { code: answer.code, stdout: answer.stdout ?? '', stderr: 'failed' }
  }
  return { run, calls, removals: () => calls.filter((c) => /worktree remove|branch -D|update-ref -d/.test(c)) }
}

// The repo's branches and remote refs with each branch's upstream, read once a sweep.
const UPSTREAMS = 'git for-each-ref --format=%(refname)%00%(upstream) refs/heads refs/remotes'

const checkout: Checkout = { folder: '/repo', path: '/work/s1/repo', branch: 'kothar/space', from: 'main' }
// The branches' tips: feat/x's is the merged pull request's commit; kothar/space is the branch Kothar made.
const X = 'a'.repeat(40)
const K = 'b'.repeat(40)
const tips = (branch: string, sha: string) => ({
  [`git rev-parse --verify --quiet refs/heads/${branch}^{commit}`]: sha,
  [`git for-each-ref --format=%(objectname)%00%(worktreepath) refs/heads/${branch}`]: sha,
})
const clean = {
  'git symbolic-ref --quiet --short HEAD': 'feat/x',
  'git status --porcelain -z --ignored=matching': '',
  ...tips('feat/x', X),
  ...tips('kothar/space', K),
  [`git merge-base --is-ancestor ${K} ${X}`]: '',
}

// What the last Fetch found: feat/x's pull request #12, merged (or in another state), at feat/x's tip.
const known = (state = 'MERGED', number = 12, head = X) => (_path: string, _branch: string) => ({ number, state, head })
const merged = known()

describe('cleaning up a checkout', () => {
  it('removes it and its branches once the last Fetch found its pull request merged', async () => {
    const fake = fakeRun(clean)
    expect(await cleanupCheckout(fake.run, checkout, '/work/s1', () => true, merged)).toEqual({
      removed: true,
      branch: 'feat/x',
      reason: 'its pull request #12 was merged',
    })
    expect(fake.removals()).toEqual([
      '/repo: git worktree remove /work/s1/repo',
      `/repo: git update-ref -d refs/heads/feat/x ${X}`,
      `/repo: git update-ref -d refs/heads/kothar/space ${K}`,
    ])
  })

  it('keeps the branch Kothar made when it has work the merged branch lacks', async () => {
    const fake = fakeRun({
      ...clean,
      [`git merge-base --is-ancestor ${K} ${X}`]: { code: 1 },
    })
    await cleanupCheckout(fake.run, checkout, '/work/s1', () => true, merged)
    expect(fake.removals()).toEqual(['/repo: git worktree remove /work/s1/repo', `/repo: git update-ref -d refs/heads/feat/x ${X}`])
  })

  it('without a known pull request, removes a pushed branch whose upstream is gone and whose tip is on the default branch', async () => {
    const fake = fakeRun({
      ...clean,
      [UPSTREAMS]: 'refs/heads/feat/x\0refs/remotes/origin/feat/x\nrefs/heads/main\0refs/remotes/origin/main\nrefs/remotes/origin/main\0',
      'git symbolic-ref --short refs/remotes/origin/HEAD': 'origin/main',
      [`git merge-base --is-ancestor ${X} origin/main`]: '',
    })
    expect(await cleanupCheckout(fake.run, checkout, '/work/s1')).toMatchObject({
      removed: true,
      reason: 'it was merged into origin/main',
    })
  })

  it("keeps a branch that was never pushed, even when it's level with the default branch", async () => {
    const fake = fakeRun({
      ...clean,
      [UPSTREAMS]: 'refs/heads/feat/x\0\nrefs/heads/main\0refs/remotes/origin/main\nrefs/remotes/origin/main\0',
      'git symbolic-ref --short refs/remotes/origin/HEAD': 'origin/main',
      [`git merge-base --is-ancestor ${X} origin/main`]: '',
    })
    expect(await cleanupCheckout(fake.run, checkout, '/work/s1')).toEqual({ removed: false, why: 'not merged' })
    expect(fake.removals()).toEqual([])
  })

  it('keeps a checkout with uncommitted or untracked files', async () => {
    const fake = fakeRun({
      ...clean,
      'git status --porcelain -z --ignored=matching': '?? notes.txt',
    })
    const kept = await cleanupCheckout(fake.run, checkout, '/work/s1', () => true, merged)
    expect(kept).toEqual({ removed: false, why: 'uncommitted changes' })
    expect(fake.removals()).toEqual([])
  })

  it("never touches the user's own checkout, or a path outside the space's work folder", async () => {
    const fake = fakeRun(clean)
    const own = { ...checkout, path: '/repo' }
    expect(await cleanupCheckout(fake.run, own, '/work/s1', () => true, merged)).toMatchObject({ removed: false })
    expect(await cleanupCheckout(fake.run, checkout, '/work/s2')).toMatchObject({ removed: false })
    expect(await cleanupCheckout(fake.run, checkout, undefined)).toMatchObject({ removed: false })
    expect(fake.calls).toEqual([])
  })

  it('keeps it when a chat starts running before the removal', async () => {
    const fake = fakeRun(clean)
    expect(await cleanupCheckout(fake.run, checkout, '/work/s1', () => false, merged)).toEqual({
      removed: false,
      why: 'in use by a running chat',
    })
    expect(fake.removals()).toEqual([])
  })

  it('keeps a checkout git refuses to remove, such as one whose own folder is gone, and deletes no branch', async () => {
    const fake = fakeRun({ ...clean, 'git worktree remove /work/s1/repo': { code: 128 } })
    expect(await cleanupCheckout(fake.run, checkout, '/work/s1', () => true, merged)).toEqual({ removed: false, why: 'git kept it: failed' })
    expect(fake.removals()).toEqual(['/repo: git worktree remove /work/s1/repo'])
  })

  it('says so when the checkout went but git kept its branch', async () => {
    const fake = fakeRun({ ...clean, [`git update-ref -d refs/heads/feat/x ${X}`]: { code: 1 } })
    expect(await cleanupCheckout(fake.run, checkout, '/work/s1', () => true, merged)).toEqual({
      removed: true,
      branch: 'feat/x',
      reason: 'its pull request #12 was merged',
      branchKept: true,
    })
  })

  it('keeps a detached checkout, and one where git status fails', async () => {
    const detached = fakeRun({ ...clean, 'git symbolic-ref --quiet --short HEAD': { code: 1 } })
    expect(await cleanupCheckout(detached.run, checkout, '/work/s1')).toMatchObject({ removed: false })
    const broken = fakeRun({ ...clean, 'git status --porcelain -z --ignored=matching': { code: 128 } })
    expect(await cleanupCheckout(broken.run, checkout, '/work/s1')).toMatchObject({ removed: false })
    expect([...detached.removals(), ...broken.removals()]).toEqual([])
  })

  it('never fetches or asks GitHub: an open pull request, or none known, goes by local refs alone', async () => {
    const fake = fakeRun({ ...clean, [UPSTREAMS]: 'refs/heads/feat/x\0\nrefs/heads/main\0refs/remotes/origin/main\nrefs/remotes/origin/main\0' })
    expect(await cleanupCheckout(fake.run, checkout, '/work/s1', () => true, known('OPEN'))).toEqual({ removed: false, why: 'not merged' })
    expect(await cleanupCheckout(fake.run, checkout, '/work/s1')).toEqual({ removed: false, why: 'not merged' })
    const copies = await cleanupSubagentCopies(fake.run, { workerCheckouts: [{ ...checkout, path: '/', worker: 'w', name: 'w', state: 'review' }] })
    expect(copies).toEqual([])
    expect(await cleanupStrayWorktrees(fake.run, { workDir: '/work/s1', checkouts: [checkout] })).toEqual([])
    expect(fake.calls.filter((c) => /^gh |git fetch|git pull|ls-remote/.test(c.replace(/^[^:]*: /, '')))).toEqual([])
    expect(fake.calls.length).toBeGreaterThan(0)
  })
})

function tempDir() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kothar-git-cleanup-')))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const until = (check: () => boolean) => waitUntil(check, { tries: 1000 })

const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=T', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' })

describe('after a turn, with real git', () => {
  // A repo with an origin; the agent's first turn makes feat/x in its checkout, commits and pushes it.
  async function merged(cleanup: boolean) {
    const origin = tempDir()
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
    const repo = tempDir()
    execFileSync('git', ['clone', '-q', origin, repo])
    writeFileSync(join(repo, 'a.txt'), 'a\n')
    sh(repo, 'add', '.')
    sh(repo, 'commit', '-q', '-m', 'first')
    sh(repo, 'push', '-q', '-u', 'origin', 'main')
    sh(repo, 'remote', 'set-head', 'origin', 'main')
    let turn = 0
    const script = (options: SessionOptions): FakeStep[] => {
      if (turn++ === 0) {
        sh(options.cwd, 'switch', '-q', '-c', 'feat/x')
        writeFileSync(join(options.cwd, 'b.txt'), 'b\n')
        sh(options.cwd, 'add', '.')
        sh(options.cwd, 'commit', '-q', '-m', 'feature')
        sh(options.cwd, 'push', '-q', '-u', 'origin', 'feat/x')
        // A worktree of the agent's own beside the checkout, pushed too.
        const stray = join(dirname(options.cwd), 'stray')
        sh(options.cwd, 'worktree', 'add', '-q', '-b', 'stray', stray, 'main')
        writeFileSync(join(stray, 'c.txt'), 'c\n')
        sh(stray, 'add', '.')
        sh(stray, 'commit', '-q', '-m', 'stray')
        sh(stray, 'push', '-q', '-u', 'origin', 'stray')
      }
      return [{ type: 'text.completed', text: 'Done' }]
    }
    const garage = tempDir()
    // No gh here, so the merge is found through git alone.
    const machine: Machine = {
      ...sandboxingMachine,
      run: (command, args, options) =>
        command === 'gh'
          ? Promise.resolve({ code: null, stdout: '', stderr: 'spawn gh ENOENT' })
          : sandboxingMachine.run(command, args, options),
    }
    const env = { KOTHAR_ENGINE: 'fake', KOTHAR_GARAGE: garage, KOTHAR_WORK: join(garage, 'work'), KOTHAR_PORT: '0' }
    const kothar = await startCore({ env, adapters: [createFakeAdapter(script, 0)], extensions: [createGitExtension()], machine })
    cleanups.push(() => kothar.close(true))
    const { core } = kothar
    const handle = (m: Parameters<typeof core.handle>[0]) => core.handle(m, () => {})
    // Merged checkouts are removed only on a separate branch: a new install edits git folders in place.
    handle({ type: 'gitMode.set', mode: 'worktree' })
    handle({ type: 'extension.setEnabled', extensionId: 'git', enabled: true })
    if (!cleanup) handle({ type: 'extension.setValue', extensionId: 'git', key: 'cleanup', value: false })
    handle({ type: 'chat.create', name: 'Space', folders: [repo] })
    const id = core.chats()[0]!.id
    const chat = () => core.chats().find((c) => c.id === id)!
    const send = async () => {
      const turns = chat().entries.filter((e) => e.type === 'turn.completed').length
      handle({ type: 'chat.send', chatId: id, text: 'Go' })
      const ended = () => chat().entries.filter((e) => e.type === 'turn.completed').length
      await until(() => chat().status === 'idle' && ended() > turns)
    }
    await send()
    const path = chat().worktrees![repo]!.path
    // Merged on GitHub, which deletes the branch.
    const elsewhere = tempDir()
    execFileSync('git', ['clone', '-q', origin, elsewhere])
    sh(elsewhere, 'merge', '-q', '--no-ff', '-m', 'Merge feat/x', 'origin/feat/x')
    sh(elsewhere, 'merge', '-q', '--no-ff', '-m', 'Merge stray', 'origin/stray')
    sh(elsewhere, 'push', '-q', 'origin', 'main', ':feat/x', ':stray')
    const stray = join(dirname(path), 'stray')
    await send()
    const notes = () => chat().entries.flatMap((e) => (e.type === 'extension.note' ? [e.text] : []))
    // The Git tab's Fetch button: the only thing that fetches.
    const fetch = () => handle({ type: 'extension.panel.action', chatId: id, extension: 'git', panel: 'changes', action: { name: 'fetch' } })
    return { repo, path, stray, chat, notes, send, fetch }
  }

  it('removes the merged checkout and its branch once the user fetches, notes it, and the next message makes a new checkout', async () => {
    const t = await merged(true)
    // The turn's end didn't fetch, so this computer doesn't know yet that feat/x was merged and deleted.
    expect(existsSync(t.path)).toBe(true)
    expect(sh(t.repo, 'branch', '-r')).toContain('origin/feat/x')
    t.fetch()
    await until(() => t.notes().some((n) => n.startsWith('Removed')))
    expect(t.notes()).toContain('Removed the worktree of feat/x: it was merged into origin/main')
    expect(existsSync(t.path)).toBe(false)
    expect(sh(t.repo, 'branch', '--list', 'feat/x')).toBe('')
    // The user's own checkout is as it was.
    expect(sh(t.repo, 'symbolic-ref', '--short', 'HEAD').trim()).toBe('main')
    // The agent's own merged worktree goes too.
    await until(() => !existsSync(t.stray) && sh(t.repo, 'branch', '--list', 'stray') === '')
    await t.send()
    expect(existsSync(t.chat().worktrees![t.repo]!.path)).toBe(true)
  })

  it('leaves everything when the setting is off, even after a Fetch', async () => {
    const t = await merged(false)
    t.fetch()
    await until(() => !sh(t.repo, 'branch', '-r').includes('origin/feat/x'))
    // real-time: absence check: nothing is removed with the setting off
    await new Promise((r) => setTimeout(r, 300))
    expect(existsSync(t.path)).toBe(true)
    expect(existsSync(t.stray)).toBe(true)
    expect(t.notes().some((n) => n.startsWith('Removed'))).toBe(false)
  })
})

describe("cleaning up an agent's other worktrees, with real git", () => {
  const repoWithOrigin = () => {
    const origin = tempDir()
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
    const repo = tempDir()
    sh(repo, 'init', '-q', '-b', 'main')
    writeFileSync(join(repo, 'a.txt'), 'a\n')
    sh(repo, 'add', '.')
    sh(repo, 'commit', '-q', '-m', 'first')
    sh(repo, 'remote', 'add', 'origin', origin)
    sh(repo, 'push', '-q', '-u', 'origin', 'main')
    return { origin, repo }
  }
  // A worktree on a new branch with one commit; pushed, merged into main and deleted on the remote unless told not.
  const branchIn = (
    { origin, repo }: { origin: string; repo: string },
    path: string,
    branch: string,
    { push = true, merge = true, gone = true } = {},
  ) => {
    if (!existsSync(path)) sh(repo, 'worktree', 'add', '-q', '-b', branch, path, 'main')
    writeFileSync(join(path, `${branch.replace('/', '-')}.txt`), 'work\n')
    sh(path, 'add', '-A')
    sh(path, 'commit', '-q', '-m', branch)
    if (push) sh(path, 'push', '-q', '-u', 'origin', branch)
    if (merge) {
      sh(repo, 'merge', '-q', '--no-ff', '-m', `Merge ${branch}`, branch)
      sh(repo, 'push', '-q', 'origin', 'main')
    }
    if (push && gone) execFileSync('git', ['-C', origin, 'update-ref', '-d', `refs/heads/${branch}`])
    return path
  }
  const run: ExtensionHost['run'] = async (command, args, options) => {
    try {
      const stdout = execFileSync(command, args, { cwd: options?.cwd, encoding: 'utf8', stdio: 'pipe' })
      return { code: 0, stdout, stderr: '' }
    } catch (error) {
      const e = error as { status?: number; stdout?: string; stderr?: string }
      return { code: e.status ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' }
    }
  }
  const spaceOf = (remote: { repo: string }) => {
    const workDir = tempDir()
    const own = branchIn({ ...remote, origin: '' }, join(workDir, 'repo'), 'kothar/app', { push: false, merge: false })
    const checkouts: Checkout[] = [{ folder: remote.repo, path: own, branch: 'kothar/app' }]
    return { workDir, own, space: { workDir, checkouts } }
  }

  it('removes one in the work folder once its branch is merged and gone upstream, and keeps every other', async () => {
    const remote = repoWithOrigin()
    const { repo } = remote
    const { workDir, own, space } = spaceOf(remote)
    const merged = branchIn(remote, join(workDir, 'merged'), 'merged')
    const dirty = branchIn(remote, join(workDir, 'dirty'), 'dirty')
    writeFileSync(join(dirty, 'notes.txt'), 'not committed\n')
    const unmerged = branchIn(remote, join(workDir, 'unmerged'), 'unmerged', { merge: false })
    const local = branchIn(remote, join(workDir, 'local'), 'local', { push: false })
    const outside = branchIn(remote, join(tempDir(), 'outside'), 'outside')

    // The cleanup never fetches, so without one it doesn't know the branches went; after the user's Fetch it does.
    expect(await cleanupStrayWorktrees(run, space)).toEqual([])
    sh(repo, 'fetch', '-q', '--prune')
    expect(await cleanupStrayWorktrees(run, space)).toEqual([merged])
    expect(existsSync(merged)).toBe(false)
    expect(sh(repo, 'worktree', 'list', '--porcelain')).not.toContain(merged)
    expect(sh(repo, 'branch', '--format=%(refname:short)').trim().split('\n')).toEqual([
      'dirty',
      'kothar/app',
      'local',
      'main',
      'outside',
      'unmerged',
    ])
    for (const kept of [own, dirty, unmerged, local, outside]) expect(existsSync(kept), kept).toBe(true)
    expect(sh(repo, 'branch', '-r')).not.toContain('origin/merged')
  })

  it('keeps it when a chat in the space starts running before the removal, and does nothing while one runs', async () => {
    const remote = repoWithOrigin()
    const { workDir, space } = spaceOf(remote)
    const merged = branchIn(remote, join(workDir, 'merged'), 'merged')
    sh(remote.repo, 'fetch', '-q', '--prune')

    expect(await cleanupStrayWorktrees(run, space, () => false)).toEqual([])
    let checks = 0
    // Idle when asked first; running by the time it would remove the worktree.
    expect(await cleanupStrayWorktrees(run, space, () => checks++ === 0)).toEqual([])
    expect(checks).toBe(2)
    expect(existsSync(merged)).toBe(true)
  })

  it('does nothing for a space without a work folder', async () => {
    const remote = repoWithOrigin()
    const { space } = spaceOf(remote)
    expect(await cleanupStrayWorktrees(run, { ...space, workDir: undefined })).toEqual([])
  })
})

describe('subagents’ copies merged outside Kothar', () => {
  const copy = (state: 'working' | 'review' | 'kept', path = '/work/s1/repo-copy') => ({ folder: '/repo', path, branch: 'kothar/w1', from: 'main', worker: 'w1', name: 'You are TOTALS.', state })

  it('removes a done, clean copy whose pull request was merged, deleting its branch with -d', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kothar-copy-')))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const fake = fakeRun({
      'git symbolic-ref --quiet --short HEAD': 'feat/totals',
      'git status --porcelain -z --ignored=matching': '',
      ...tips('feat/totals', X),
      'git branch -d feat/totals': '',
    })
    const removed = await cleanupSubagentCopies(fake.run, { workerCheckouts: [copy('review', dir), copy('working', dir)] }, () => true, known('MERGED', 9))
    expect(removed).toEqual([{ path: dir, worker: 'w1', name: 'You are TOTALS.', branch: 'feat/totals', reason: 'its pull request #9 was merged' }])
    expect(fake.calls.filter((c) => /worktree remove|branch -[dD]/.test(c))).toEqual([`/repo: git worktree remove ${dir}`, '/repo: git branch -d feat/totals'])
  })

  it('keeps a copy still working, with changes, not merged, gone, or once a chat starts', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kothar-copy-')))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const merged = { 'git symbolic-ref --quiet --short HEAD': 'feat/t', ...tips('feat/t', X) }
    const none = async (answers: Record<string, Answer>, copies = [copy('kept', dir)], idle = () => true, pr = known('MERGED', 9)) => {
      const fake = fakeRun(answers)
      expect(await cleanupSubagentCopies(fake.run, { workerCheckouts: copies }, idle, pr)).toEqual([])
      expect(fake.calls.filter((c) => /worktree remove|branch -[dD]/.test(c))).toEqual([])
    }
    await none({ ...merged, 'git status --porcelain -z --ignored=matching': '' }, [copy('working', dir)])
    await none({ ...merged, 'git status --porcelain -z --ignored=matching': '?? new.txt' })
    await none({ 'git symbolic-ref --quiet --short HEAD': 'feat/t', 'git status --porcelain -z --ignored=matching': '' }, [copy('kept', dir)], () => true, known('OPEN', 9))
    await none({ ...merged, 'git status --porcelain -z --ignored=matching': '' }, [copy('kept', join(dir, 'missing'))])
    await none({ ...merged, 'git status --porcelain -z --ignored=matching': '' }, [copy('kept', dir)], () => false)
  })

  it('says git kept the branch when -d refuses it, as after a squash merge', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kothar-copy-')))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const fake = fakeRun({
      'git symbolic-ref --quiet --short HEAD': 'feat/t',
      'git status --porcelain -z --ignored=matching': '',
      ...tips('feat/t', X),
    })
    expect(await cleanupSubagentCopies(fake.run, { workerCheckouts: [copy('review', dir)] }, () => true, known('MERGED', 9))).toEqual([expect.objectContaining({ branch: 'feat/t', branchKept: true })])
  })
})
