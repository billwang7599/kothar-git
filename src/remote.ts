// What the Git tab knows from outside this computer (the remote's branches and GitHub's pull requests), as of the user's
// last Fetch. Kothar never sends anything on its own: nothing here runs git fetch or gh except fetchAll, which only the
// Fetch button calls. Every draw, the cleanup and the review read what the last Fetch found, kept in the
// extension's storage so it's still there after a restart, and say how old it is ("Fetched 5 min ago").
import type { ExtensionHost, ExtensionStorage, ExtensionView } from '@kothar/extension-api'
import { parsePrList, type BranchPr } from './gh-extras.ts'
import { checksOf, type PrStatus, type Target } from './repo-state.ts'

type Run = ExtensionHost['run']
const FETCH_TIMEOUT_MS = 60_000
const GH_TIMEOUT_MS = 15_000
const GIT_TIMEOUT_MS = 30_000
// Pull requests read per repo by one gh pr list: a long stack has one a branch.
const LIMIT = 300
const FILE = 'remote.json'
// No password prompt can open behind Kothar's back: git and gh fail at once instead, with words we can show.
export const NO_PROMPTS = { GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', GCM_INTERACTIVE: 'never' }

// Per worktree path: when git fetch last worked, each checked-out branch's pull request (any state, so the cleanup can
// tell a merged one), and the repo's open pull requests by branch for the Branches part, with when GitHub last listed
// them (records from before Git 1.1.2 have only at). offGitHub: the last Fetch found the repo isn't on GitHub.
export type RepoRemote = { at?: number; prs: Record<string, PrStatus>; open?: Record<string, BranchPr>; openAt?: number; offGitHub?: true }

// Why a Fetch didn't get everything, in plain words, with what to do. A repo that isn't on GitHub isn't an error.
export function fetchError(message: string): string {
  if (/could not resolve host|unable to access|network is unreachable|timed out|connection (refused|reset)|could not read from remote/i.test(message))
    return 'Couldn’t reach the remote. Check you’re online, then fetch again.'
  if (/permission denied \(publickey\)|authentication failed/i.test(message)) return 'The remote refused to sign you in. Check your git credentials, then fetch again.'
  return message.replace(/^fatal: /, '').split('\n')[0]!.trim() || 'Fetch failed.'
}

const NOT_ON_GITHUB = /no git remotes|none of the git remotes|not a github/i
// Where gh comes from, as the notice says it and links to it.
const GH_SITE = 'cli.github.com'

// What gh said, in plain words. again: what to do once it's fixed, for the button the user pressed.
export function ghError(message: string, again = 'fetch again'): string | undefined {
  if (NOT_ON_GITHUB.test(message) || /could not determine|no default remote/i.test(message)) return undefined
  // "couldn't find gh" is Kothar's own wording for a command that isn't there.
  if (/ENOENT|command not found|couldn['’]t find gh\b/i.test(message)) return `Pull requests need GitHub’s gh command, which isn’t installed. Get it from ${GH_SITE}, then ${again}.`
  if (/gh auth login|not logged in|authentication|HTTP 401/i.test(message)) return `Not signed in to GitHub. Run gh auth login in Terminal, then ${again}.`
  if (/could not resolve|timed out|connect|network|EAI_AGAIN/i.test(message)) return `Couldn’t reach GitHub. Check you’re online, then ${again}.`
  return `GitHub said: ${message.split('\n')[0]!.trim()}`
}

// "just now", "5 min ago", "3 h ago", "yesterday", "4 days ago".
export function agoText(at: number, now: number): string {
  const min = Math.floor((now - at) / 60_000)
  if (min < 1) return 'just now'
  if (min < 60) return `${min} min ago`
  const hours = Math.floor(min / 60)
  if (hours < 24) return `${hours} h ago`
  const days = Math.floor(hours / 24)
  return days === 1 ? 'yesterday' : `${days} days ago`
}

const prFrom = (pr: unknown): PrStatus | undefined => {
  const p = pr as { number?: unknown; title?: unknown; state?: unknown; url?: unknown; statusCheckRollup?: unknown; headRefOid?: unknown } | null
  if (typeof p?.number !== 'number') return undefined
  const checks = checksOf(p.statusCheckRollup)
  // The commit it had: the cleanup counts a merged one only while the branch is still there (cleanup.ts).
  const head = typeof p.headRefOid === 'string' && /^[0-9a-f]{40,64}$/.test(p.headRefOid) ? p.headRefOid : undefined
  return { number: p.number, title: String(p.title ?? ''), state: String(p.state ?? ''), url: String(p.url ?? ''), ...(checks && { checks }), ...(head && { head }) }
}

// run, caught: a command that can't start (no gh) answers like one that failed. No password prompt can open behind
// Kothar's back or hold the Fetch until it times out: git and gh fail at once instead, with words we can show.
const tryRun = async (run: Run, command: string, args: string[], cwd: string, timeoutMs: number) => {
  try {
    return await run(command, args, { cwd, timeoutMs, env: NO_PROMPTS })
  } catch (error) {
    return { code: null, stdout: '', stderr: error instanceof Error ? error.message : String(error) }
  }
}

// Up to this many worktree branches in a repo, each is asked with its own gh pr view, as gh itself picks its pull request.
const ONE_BY_ONE = 2

// Every pull request of the repo by its branch, from one gh pr list: an open one first, else the newest (gh lists newest
// first), never one from a fork. Open ones' checks come from the open list, which has them. cut: the list may be missing
// older ones. undefined when gh couldn't list them.
async function allPrs(run: Run, cwd: string, open: Map<string, BranchPr> | undefined) {
  const out = await tryRun(run, 'gh', ['pr', 'list', '--state', 'all', '--limit', String(LIMIT), '--json', 'number,title,state,url,headRefName,headRefOid,isCrossRepository'], cwd, GH_TIMEOUT_MS)
  if (out.code !== 0) return undefined
  let list: unknown
  try {
    list = JSON.parse(out.stdout)
  } catch {
    return undefined
  }
  if (!Array.isArray(list)) return undefined
  const prs = new Map<string, PrStatus>()
  for (const item of list) {
    if (item?.isCrossRepository === true || typeof item?.headRefName !== 'string') continue
    const pr = prFrom(item)
    if (!pr) continue
    const had = prs.get(item.headRefName)
    if (had && (had.state === 'OPEN' || pr.state !== 'OPEN')) continue
    const checks = pr.state === 'OPEN' ? open?.get(item.headRefName)?.checks : undefined
    prs.set(item.headRefName, { ...pr, ...(checks && { checks }) })
  }
  return { prs, cut: list.length >= LIMIT }
}

export function createRemote(now: () => number) {
  let kept: Record<string, RepoRemote> | undefined
  let storage: ExtensionStorage | undefined
  // Per chat: a Fetch under way, and what the last one couldn't do.
  const running = new Map<string, Promise<void>>()
  const errors = new Map<string, string>()

  const all = (host: ExtensionHost) => {
    if (kept) return kept
    storage = host.storage
    try {
      const saved = JSON.parse(storage.read(FILE) ?? '{}')
      kept = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {}
    } catch {
      kept = {}
    }
    return kept!
  }
  const save = () => storage?.write(FILE, `${JSON.stringify(kept ?? {}, null, 2)}\n`)

  const of = (host: ExtensionHost, path: string): RepoRemote | undefined => all(host)[path]

  // The branch's pull request as of the last Fetch.
  const prOf = (host: ExtensionHost, path: string, branch: string) => of(host, path)?.prs[branch]
  // The repo's open pull requests as of the last Fetch, by branch; undefined when no Fetch read them.
  const openPrs = (host: ExtensionHost, path: string) => {
    const open = of(host, path)?.open
    return open ? new Map(Object.entries(open)) : undefined
  }
  // When GitHub last listed the pull requests shown for these worktrees: the oldest, so none is older than it says.
  const openAt = (host: ExtensionHost, paths: string[]) => {
    const times = paths.flatMap((p) => {
      const kept = of(host, p)
      const at = kept?.open && (kept.openAt ?? kept.at)
      return at === undefined ? [] : [at]
    })
    return times.length ? Math.min(...times) : undefined
  }
  const offGitHub = (host: ExtensionHost, path: string) => of(host, path)?.offGitHub === true
  // When git fetch last worked for any of these worktrees.
  const fetchedAt = (host: ExtensionHost, paths: string[]) => {
    const times = paths.map((p) => of(host, p)?.at).filter((t): t is number => t !== undefined)
    return times.length ? Math.max(...times) : undefined
  }

  // The Fetch: git fetch --prune once per repo, then gh pr list once per repo and each worktree's branch's pull
  // request: by gh pr view for one or two, from one more gh pr list for more. One failure doesn't stop the rest; the first one's words show in the tab until the next Fetch.
  const fetchAll = (host: ExtensionHost, chatId: string, targets: Target[], branchOf: (path: string) => Promise<string | undefined>) => {
    const under = running.get(chatId)
    if (under) return under
    errors.delete(chatId)
    const done = (async () => {
      const problems: string[] = []
      const store = all(host)
      const byFolder = new Map<string, Target[]>()
      for (const t of targets) byFolder.set(t.folder, [...(byFolder.get(t.folder) ?? []), t])
      await Promise.all(
        [...byFolder.values()].map(async (group) => {
          const cwd = group[0]!.path
          const remotes = await tryRun(host.run, 'git', ['-C', cwd, 'remote'], cwd, GIT_TIMEOUT_MS)
          const noRemote = remotes.code === 0 && !remotes.stdout.trim()
          let gitWorked = true
          if (remotes.code === 0 && !noRemote) {
            const fetched = await tryRun(host.run, 'git', ['-C', cwd, 'fetch', '--prune', '--quiet'], cwd, FETCH_TIMEOUT_MS)
            if (fetched.code !== 0) {
              gitWorked = false
              problems.push(fetchError(fetched.stderr))
            }
          }
          const fields = 'number,title,headRefName,url,statusCheckRollup,isCrossRepository'
          const list = await tryRun(host.run, 'gh', ['pr', 'list', '--state', 'open', '--limit', String(LIMIT), '--json', fields], cwd, GH_TIMEOUT_MS)
          // With no remote it can't be on GitHub, whatever gh (missing, signed out) says about itself.
          const off = list.code !== 0 && (noRemote || NOT_ON_GITHUB.test(list.stderr))
          const listProblem = list.code === 0 || off ? undefined : ghError(list.stderr)
          if (listProblem) problems.push(listProblem)
          const open = list.code === 0 ? parsePrList(list.stdout, checksOf) : undefined
          // gh can't reach GitHub at all: don't ask once a branch.
          const ghWorks = list.code === 0
          const branches = new Map<string, string | undefined>()
          if (ghWorks) for (const t of group) branches.set(t.path, await branchOf(t.path))
          // Many worktrees: one gh pr list of every state for the repo, rather than a gh pr view a branch (a space with a
          // hundred subagent worktrees asked GitHub a hundred times). A branch it can't have seen (the list was cut at
          // LIMIT) is still asked on its own.
          const named = [...branches.values()].filter((b) => b && b !== 'HEAD')
          const everyPr = named.length > ONE_BY_ONE ? await allPrs(host.run, cwd, open) : undefined
          const view = async (path: string, branch: string) => {
            const listed = everyPr?.prs.get(branch)
            if (listed || (everyPr && !everyPr.cut)) return listed
            const viewed = await tryRun(host.run, 'gh', ['pr', 'view', branch, '--json', 'number,title,state,url,headRefOid,statusCheckRollup'], path, GH_TIMEOUT_MS)
            return viewed.code === 0 ? (() => { try { return prFrom(JSON.parse(viewed.stdout)) } catch { return undefined } })() : undefined
          }
          await Promise.all(
            group.map(async (t) => {
              const prs: Record<string, PrStatus> = {}
              const branch = branches.get(t.path)
              if (branch && branch !== 'HEAD') {
                const pr = await view(t.path, branch)
                if (pr) prs[branch] = pr
              }
              const before = store[t.path]
              const at = gitWorked ? now() : before?.at
              // What gh couldn't read stays as the last Fetch had it, with its age, so a failed one doesn't blank the tab.
              const openWas = before?.openAt ?? before?.at
              const kept = before?.open && !ghWorks && !off ? { open: before.open, ...(openWas !== undefined && { openAt: openWas }) } : {}
              store[t.path] = {
                ...(at !== undefined && { at }),
                prs: ghWorks ? prs : (before?.prs ?? {}),
                ...(open ? { open: Object.fromEntries(open), openAt: now() } : kept),
                ...(off && { offGitHub: true as const }),
              }
            }),
          )
        }),
      )
      save()
      const first = [...new Set(problems)][0]
      if (first) errors.set(chatId, first)
    })().finally(() => running.delete(chatId))
    running.set(chatId, done)
    return done
  }

  // After a push: the repo's open pull requests as gh listed them, kept as a Fetch's are, so the marks show the new
  // ones. When the repo was last fetched stays as it was: only the pull requests were read.
  const noteOpen = (host: ExtensionHost, path: string, open: Map<string, BranchPr>) => {
    const store = all(host)
    const before = store[path]
    const plain = [...open].map(([name, pr]): [string, BranchPr] => [name, { number: pr.number, title: pr.title, url: pr.url, ...(pr.checks && { checks: pr.checks }) }])
    store[path] = { ...(before?.at !== undefined && { at: before.at }), prs: before?.prs ?? {}, open: Object.fromEntries(plain), openAt: now() }
    save()
  }

  const forget = (paths: string[]) => {
    if (!kept) return
    let gone = false
    for (const p of paths) if (kept[p]) gone = delete kept[p]
    if (gone) save()
  }

  return {
    prOf,
    openPrs,
    openAt,
    offGitHub,
    fetchedAt,
    fetchAll,
    noteOpen,
    forget,
    fetching: (chatId: string) => running.has(chatId),
    errorOf: (chatId: string) => errors.get(chatId),
    clearError: (chatId: string) => errors.delete(chatId),
  }
}

// The tab's Fetch, on its title line beside Refresh: quiet, and its tooltip says how old what's shown is. While it
// runs it reads Fetching… and can't be pressed twice.
export function fetchButton(options: { fetching: boolean; at?: number; now: number }): Extract<ExtensionView, { type: 'button' }> {
  if (options.fetching) return { type: 'button', label: 'Fetching…', variant: 'ghost', action: { name: 'fetch' }, disabled: true, hint: 'Getting new commits and pull requests' }
  const hint = options.at === undefined ? 'Get new commits and pull requests; not fetched yet' : `Last fetched ${agoText(options.at, options.now)}`
  return { type: 'button', label: 'Fetch', variant: 'ghost', action: { name: 'fetch' }, hint }
}

// What a Fetch that failed says, at the top of the tab, with Try again, and where to get gh when that's what is missing.
export function fetchNotice(error: string | undefined): ExtensionView[] {
  if (!error) return []
  const site: ExtensionView[] = error.includes(GH_SITE) ? [{ type: 'link', text: 'Get gh', url: `https://${GH_SITE}` }] : []
  return [{ type: 'notice', tone: 'error', text: error, buttons: [{ type: 'button', label: 'Try again', variant: 'normal', action: { name: 'fetch' } }, ...site] }]
}
