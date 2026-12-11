import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import type {
  ChatDetail,
  Checkout,
  Extension,
  ExtensionAction,
  ExtensionContext,
  ExtensionHost,
  ExtensionListItem,
  ExtensionStorage,
  ExtensionValues,
  ExtensionView,
} from '@kothar/extension-api'
import {
  countText,
  customCommands,
  loadChecks,
  planTools,
  runChecks,
  saveChecks,
  treeFingerprint,
  type CheckResults,
  type Problem,
  type ToolOutcome,
} from './checks.ts'
import { cleanupCheckout, cleanupStrayWorktrees, cleanupSubagentCopies } from './cleanup.ts'
import { repoFileOf, unchangedFileView, type LinkedFile } from './file-links.ts'
import { checksView, elsewhereView, problemComment, splitProblems, toneOf, type RepoChecks } from './problems.ts'
import { parseNumstat, type FileChange } from './numstat.ts'
import { mayChangeRefs, rareKeyOf, refsSignature, type RareCache, type RareReads } from './rare-reads.ts'
import { backToMain, branchActions, deleteBranch, tryIt } from './branch-actions.ts'
import { belowOf, createBranchReads, splitDiff, summaryOf } from './branch-reads.ts'
import { checkoutBody, checkoutTabs, sectionKeyOf, sectionOf, splitAction, type ReviewDiffs, type ReviewFile } from './checkout-review.ts'
import {
  branchStatus,
  branchViewKey,
  commitsView,
  filesView,
  fingerprintOf,
  loadBranchViewed,
  overviewView,
  REVIEW_TABS,
  saveBranchViewed,
  STACK_READ_MAX,
  stackOverview,
  statusRow,
  tabsView,
  viewedFiles,
  WHOLE_STACK,
  wholeStackRow,
  type ReviewTab,
  type StackRow,
} from './branch-review.ts'
import { createPrLists, needALook, prBadge, prLine, type BranchPr } from './gh-extras.ts'
import { branchesView, branchSide, groupsOf, STACKS, standsText, type BranchGroup } from './stack-view.ts'
import { cachedStacks, type Branch, type RepoStacks, type StackCache } from './stacks.ts'
import { attributeKinds, DIFF_CONTEXT, fingerprints, generatedKind, loadViewed, saveViewed, staleTicks, viewKey } from './less-noise.ts'
import {
  anchorOf,
  diffRows,
  loadComments,
  reviewMessage,
  saveComments,
  SENT_FILE,
  type Group,
  type ReviewComment,
  type ReviewTarget,
} from './review.ts'

// The Git tab lists each git folder of a space as its agents left it, one block each, and a note follows a turn that
// changed files. Each is a block of its own: a plain status line, its git details on hover. Agents already use git and gh through their shell, so this adds no tools. Under them, the
// repo's branches as stacks (stacks.ts, stack-view.ts), which open in a pop-out (STACKS). The tab changes the repo in
// three ways only: its cleanup (a checkout whose branch is merged goes, cleanup.ts), and the pop-out's Try it and Delete
// (branch-actions.ts), each asked first and refusing rather than risking work. Every git and gh call goes through the
// Machine (host.run). A checkout's card opens it in the pop-out's review (REVIEW), laid out as a
// pull request's and as a branch's in the stack pop-out (checkout-review.ts): Overview, Files changed with Read ticks,
// checks and comments on lines of a diff, which go to the space's agent in one message (review.ts), and Commits.

export const PANEL = 'changes'
export const REVIEW = 'changes-review'
const GIT_TIMEOUT_MS = 30_000
const GH_TIMEOUT_MS = 15_000
// gh asks GitHub, so a PR's status is kept this long between draws, unless the user refreshes or a turn ends.
export const PR_TTL_MS = 60_000
// A group lists at most this many files; a build folder an agent forgot to ignore can hold thousands.
export const FILES_MAX = 200
// While a space's agents work, its tabs are drawn again at most this often after their shell commands, edits and turn
// ends; and a repo's state, once read, is shared by every tab showing it for this long.
export const LIVE_REFRESH_MS = 3000

type Run = ExtensionHost['run']

export type PrStatus = {
  number: number
  title: string
  state: string
  url: string
  checks?: 'passing' | 'failing' | 'running'
}

// One git folder of a space: its checkout in the work folder, or the folder itself before the first message.
// label: the card's title, when the folder's name isn't enough (a worker's own checkout). about: a subagent's whole
// name, only when its title was cut short, for the title's hint.
// stands: a subagent's, where its work is: still going, waiting for the user's review, or kept for later.
// checkout.countFrom: a subagent's copy, where its own work starts (WorkerCheckoutDetail).
type Target = { folder: string; path: string; checkout?: Checkout & { countFrom?: string }; label?: string; about?: string; stands?: 'working' | 'review' | 'kept' }

export type RepoState = {
  target: Target
  branch?: string
  // The commit checked out when no branch is (branch is then HEAD).
  detached?: string
  upstream?: string
  ahead?: number
  behind?: number
  // What committed changes are counted against: the branch the checkout was made from, else the default branch.
  base?: string
  // The commit they're counted from: where base and HEAD meet, or a subagent's own start (countFrom) when Kothar
  // knows it, so work it sits on top of that isn't its own isn't counted.
  forkPoint?: string
  // The commit checked out, when there is one.
  head?: string
  // How many commits HEAD has that base hasn't, counted from base itself (not a subagent's own start), so a worktree
  // whose own work since its start is nothing still says it's ahead.
  aheadOfBase?: number
  remote?: boolean
  committed: FileChange[]
  uncommitted: FileChange[]
  pr?: PrStatus
  error?: string
}

async function git(run: Run, cwd: string, args: string[], ok = [0]) {
  const result = await run('git', ['-C', cwd, ...args], { cwd, timeoutMs: GIT_TIMEOUT_MS })
  if (!ok.includes(result.code ?? -1)) throw new Error(result.stderr.trim() || `git ${args[0]} failed`)
  return result.stdout
}

const tryGit = (run: Run, cwd: string, args: string[]) => git(run, cwd, args).then((out) => out.trim(), () => undefined)

const namesOf = (out: string) => new Set(out.split('\0').filter(Boolean))

const NUMSTAT = ['diff', '--numstat', '-z', '--find-renames']

export function checksOf(rollup: unknown): PrStatus['checks'] {
  if (!Array.isArray(rollup) || !rollup.length) return undefined
  const states = rollup.map((c) => String(c?.conclusion || c?.state || c?.status || '').toUpperCase())
  if (states.some((s) => ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED'].includes(s))) {
    return 'failing'
  }
  if (states.some((s) => !['SUCCESS', 'NEUTRAL', 'SKIPPED', 'COMPLETED'].includes(s))) return 'running'
  return 'passing'
}

// A folder git can open: it holds .git, and a worktree's .git file still names an admin folder that exists. Sync and
// cheap, because it also decides whether the tab shows.
export function isRepo(path: string) {
  const dotGit = join(path, '.git')
  try {
    if (statSync(dotGit).isDirectory()) return true
    const gitdir = readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+)$/m)?.[1]?.trim()
    return !!gitdir && existsSync(resolve(path, gitdir))
  } catch {
    return false
  }
}

export function targetsOf(host: ExtensionHost, chatId: string): Target[] {
  const space = host.space(chatId)
  if (!space) return []
  // A checkout the cleanup removed stays in the space's record until its next message makes a new one. The Machine is
  // this computer for now, so the file system can tell.
  const checkouts = space.checkouts
    .filter((c) => isRepo(c.path))
    .map((checkout) => ({ folder: checkout.folder, path: checkout.path, checkout }))
  // Workers' own checkouts: a worker sees only its own; the space sees its own, then each worker's that's still there,
  // counted against the space's branch it merges into.
  const all = space.workerCheckouts ?? []
  const workers = all
    .filter((c) => isRepo(c.path))
    .map(({ worker, name, state, ...checkout }) => {
      // A subagent's name is often its whole task: the title says who in a word or two, the hint the rest only when cut.
      const where = all.filter((c) => c.worker === worker).length > 1 ? ` in ${basename(checkout.folder)}` : ''
      const { title, truncated } = subagentTitle(name)
      return {
        folder: checkout.folder,
        path: checkout.path,
        checkout,
        label: `${title}${where}`,
        ...(truncated && { about: name }),
        stands: state,
        worker,
      }
    })
  const own = workers.filter((w) => w.worker === chatId)
  if (own.length) return own.map(({ worker: _, ...target }) => target)
  // A folder of the user's that went missing still shows, to say so.
  const waiting = space.folders
    .filter((f) => f.git && (!existsSync(f.path) || isRepo(f.path)) && !checkouts.some((c) => c.folder === f.path))
    .map((f) => ({ folder: f.path, path: f.path }))
  return [...checkouts, ...waiting, ...workers.map(({ worker: _, ...target }) => target)]
}

// The name a subagent's task gave it ("Name: COREDEAD. Goal: …", "bill wang. You are MEMSPLIT2. Never…" or
// "MEMSPLIT2: Bill wants…" → COREDEAD, MEMSPLIT2), if it gave one.
const givenName = (name: string) =>
  name.match(/^\s*Name:\s*([\p{L}\p{N}_-]+)\s*[.:]/u)?.[1] ??
  name.match(/\bYou are ([\p{L}\p{N}_-]+)/u)?.[1] ??
  name.match(/^\s*(\p{Lu}[\p{Lu}\p{N}_-]{2,}):\s/u)?.[1]

// A title longer than this is cut at the last word that fits, with an ellipsis.
export const TITLE_MAX = 48

// A subagent's worktree card title: the name its task gave it ("COREDEAD"), else its chat's name, cut at a word
// boundary when it's long. truncated: only then does the title's hint carry the whole name.
export function subagentTitle(name: string): { title: string; truncated: boolean } {
  const given = givenName(name)
  if (given) return { title: given, truncated: false }
  const whole = name.replace(/\s+/g, ' ').trim()
  if (whole.length <= TITLE_MAX) return { title: whole, truncated: false }
  // Up to the last space that fits; one long word with no space to cut at is cut itself rather than dropped.
  const room = whole.slice(0, TITLE_MAX + 1)
  const space = room.lastIndexOf(' ')
  const cut = (space > 0 ? room.slice(0, space) : whole.slice(0, TITLE_MAX)).replace(/[\s.,;:·–—-]+$/, '')
  return { title: `${cut}…`, truncated: true }
}

async function defaultBranch(run: Run, cwd: string) {
  const head = await tryGit(run, cwd, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])
  if (head) return head
  for (const name of ['main', 'master']) {
    if (await tryGit(run, cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`])) return name
  }
  return undefined
}

export async function prOf(run: Run, cwd: string, branch: string): Promise<PrStatus | undefined> {
  try {
    const fields = 'number,title,state,url,statusCheckRollup'
    const result = await run('gh', ['pr', 'view', branch, '--json', fields], { cwd, timeoutMs: GH_TIMEOUT_MS })
    if (result.code !== 0) return undefined
    const pr = JSON.parse(result.stdout)
    if (typeof pr?.number !== 'number') return undefined
    const checks = checksOf(pr.statusCheckRollup)
    const { number, title = '', state = '', url = '' } = pr
    return { number, title: String(title), state: String(state), url: String(url), ...(checks && { checks }) }
  } catch {
    // No gh, not signed in, no network: the tab just shows no PR.
    return undefined
  }
}

// git's own words for a folder that isn't a repo, made plain.
export function errorText(message: string, path: string) {
  if (/not a git repository/i.test(message)) return `Not a git repository: ${path}`
  return message.replace(/^fatal: /, '')
}

// The branch checked out. A repo with no commits yet still has one (unborn), which rev-parse can't name.
async function branchOf(run: Run, path: string) {
  const named = await tryGit(run, path, ['rev-parse', '--abbrev-ref', 'HEAD'])
  if (named) return named
  const unborn = await tryGit(run, path, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  if (unborn) return unborn
  // Neither: say why, in git's words.
  return (await git(run, path, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()
}

// The counts with whitespace ignored, for files git -w still lists; the rest changed only in whitespace.
function withoutWhitespace(files: FileChange[], counted: FileChange[]): FileChange[] {
  const by = new Map(counted.map((f) => [f.path, f]))
  return files.map((f) => {
    if (f.binary || f.untracked) return f
    const w = by.get(f.path)
    return w ? { ...f, added: w.added, removed: w.removed } : { ...f, added: 0, removed: 0, whitespace: true }
  })
}

// The reads that rarely change, from the cache while git's files say they haven't (rare-reads.ts), else from git.
async function rareReads(run: Run, path: string, branch: string | undefined, cache?: RareCache): Promise<RareReads> {
  const signature = cache && refsSignature(path, branch)
  const key = rareKeyOf(path, branch)
  const kept = signature ? cache.get(key) : undefined
  if (kept && kept.signature === signature) return kept.reads
  // Reads that don't depend on each other run together, so a big repo's tab waits for the slowest, not the sum.
  const [upstream, hasHead, defaultBase, remotes] = await Promise.all([
    tryGit(run, path, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']),
    tryGit(run, path, ['rev-parse', '--verify', '--quiet', 'HEAD']),
    defaultBranch(run, path),
    tryGit(run, path, ['remote']),
  ])
  const reads = { upstream, hasHead, defaultBase, remotes }
  if (cache && signature) cache.set(key, { signature, reads })
  return reads
}

// whitespace: count changes as git diff -w does. rare: where the reads that rarely change are kept between reads.
// Where committed changes are counted from: where base and HEAD meet, or, for a subagent's copy, where its own work
// starts (countFrom), when that commit is still there. A copy moved on top of other work waiting for review then counts
// only its own; a report from before countFrom, or a start since rewritten away, counts from base as before.
async function forkPointOf(run: Run, path: string, base: string, countFrom?: string) {
  if (countFrom) {
    const own = await tryGit(run, path, ['merge-base', `${countFrom}^{commit}`, 'HEAD'])
    if (own) return own
  }
  return tryGit(run, path, ['merge-base', base, 'HEAD'])
}

export async function repoState(
  run: Run,
  target: Target,
  pr?: (branch: string) => Promise<PrStatus | undefined>,
  options: { whitespace?: boolean; rare?: RareCache } = {},
) {
  const state: RepoState = { target, committed: [], uncommitted: [] }
  const { path } = target
  // The user's folder was moved or deleted. The Machine is this computer for now, so the file system can tell.
  if (!existsSync(path)) return { ...state, error: `Folder not found: ${path}` }
  try {
    state.branch = await branchOf(run, path)
    const { upstream, hasHead, defaultBase, remotes } = await rareReads(run, path, state.branch, options.rare)
    if (remotes) state.remote = true
    if (hasHead) state.head = hasHead
    if (state.branch === 'HEAD' && hasHead) state.detached = hasHead.slice(0, 7)
    state.upstream = upstream
    if (state.upstream) {
      const counts = await tryGit(run, path, ['rev-list', '--left-right', '--count', '@{upstream}...HEAD'])
      const [behind, ahead] = (counts ?? '').split(/\s+/).map(Number)
      if (Number.isFinite(ahead) && Number.isFinite(behind)) Object.assign(state, { ahead, behind })
    }
    const from = target.checkout?.from
    const base = from && from !== state.branch ? from : defaultBase
    const forkPoint = hasHead && base && base !== state.branch ? await forkPointOf(run, path, base, target.checkout?.countFrom) : undefined
    const hide = options.whitespace === true
    const [committed, tracked, staged, unstaged, untracked, prStatus, committedW, trackedW, aheadOfBase] = await Promise.all([
      base && forkPoint ? git(run, path, [...NUMSTAT, forkPoint, 'HEAD']) : undefined,
      hasHead ? git(run, path, [...NUMSTAT, 'HEAD']) : '',
      hasHead ? git(run, path, ['diff', '--cached', '--name-only', '-z', '--find-renames', 'HEAD']) : '',
      hasHead ? git(run, path, ['diff', '--name-only', '-z']) : '',
      git(run, path, ['ls-files', '--others', '--exclude-standard']),
      pr && state.branch && state.branch !== 'HEAD' ? pr(state.branch) : undefined,
      hide && base && forkPoint ? git(run, path, [...NUMSTAT, '-w', forkPoint, 'HEAD']) : undefined,
      hide && hasHead ? git(run, path, [...NUMSTAT, '-w', 'HEAD']) : undefined,
      base && forkPoint ? tryGit(run, path, ['rev-list', '--count', `${base}..HEAD`]) : undefined,
    ])
    if (base && committed !== undefined) {
      state.base = base
      state.forkPoint = forkPoint
      const ahead = Number(aheadOfBase)
      if (aheadOfBase && Number.isFinite(ahead) && ahead > 0) state.aheadOfBase = ahead
      state.committed = parseNumstat(committed)
      if (committedW !== undefined) state.committed = withoutWhitespace(state.committed, parseNumstat(committedW))
    }
    const added = untracked
      .split('\n')
      .filter(Boolean)
      .map((file) => ({ path: file, untracked: true }))
    const inIndex = namesOf(staged)
    const changedSince = namesOf(unstaged)
    const stagedOf = (f: FileChange): FileChange => {
      if (!inIndex.has(f.path)) return f
      return { ...f, staged: changedSince.has(f.path) ? 'part' : 'all' }
    }
    const trackedFiles = parseNumstat(tracked).map(stagedOf)
    state.uncommitted = [...(trackedW === undefined ? trackedFiles : withoutWhitespace(trackedFiles, parseNumstat(trackedW))), ...added]
    const listed = [...new Set([...state.committed, ...state.uncommitted].map((f) => f.path))]
    const marked = await attributeKinds(run, path, listed).catch(() => new Set<string>())
    for (const files of [state.committed, state.uncommitted]) {
      for (const f of files) {
        const kind = generatedKind(f.path) ?? (marked.has(f.path) ? 'generated' : undefined)
        if (kind) f.generated = kind
      }
    }
    if (prStatus) state.pr = prStatus
  } catch (error) {
    state.error = errorText(error instanceof Error ? error.message : String(error), path)
  }
  return state
}

export type { Group } from './review.ts'
export { parseNumstat, type FileChange } from './numstat.ts'
type Selected = { path: string; group: Group; file: string }

// What a chat's Git pop-out reviews: the checkout (its path), its tab, the commit picked in Commits, the user's
// folds in Files by section key, and the file to scroll to there, with a key that's new each time the user asks.
export type CheckoutOpen = { path?: string; tab?: ReviewTab; commit?: string; folds?: Map<string, boolean>; goTo?: { file: string; key: string } }

// whitespace: leave out changes only in whitespace (git diff -w).
export async function diffOf(run: Run, state: RepoState, group: Group, file: string, whitespace = false) {
  const { path } = state.target
  const change = state[group].find((f) => f.path === file)
  if (!change) return ''
  const flags = [`-U${DIFF_CONTEXT}`, ...(whitespace ? ['-w'] : [])]
  if (change.untracked) return git(run, path, ['diff', ...flags, '--no-index', '--', '/dev/null', file], [0, 1])
  // A rename's diff needs both paths, or git sees only a new file.
  const paths = change.from ? [change.from, file] : [file]
  if (group === 'uncommitted') return git(run, path, ['diff', ...flags, '--find-renames', 'HEAD', '--', ...paths])
  const forkPoint = state.forkPoint ?? (await git(run, path, ['merge-base', state.base!, 'HEAD'])).trim()
  return git(run, path, ['diff', ...flags, '--find-renames', forkPoint, 'HEAD', '--', ...paths])
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`

// Every changed file of a checkout as one list, by path: uncommitted and committed alike. A file changed both ways has a
// row for each, uncommitted first, since each has its own diff.
export function filesOf(state: Pick<RepoState, 'uncommitted' | 'committed'>): { group: Group; file: FileChange; twice: boolean }[] {
  const committed = new Set(state.committed.map((f) => f.path))
  const uncommitted = new Set(state.uncommitted.map((f) => f.path))
  const rows = [
    ...state.uncommitted.slice(0, FILES_MAX).map((file) => ({ group: 'uncommitted' as const, file, twice: committed.has(file.path) })),
    ...state.committed.slice(0, FILES_MAX).map((file) => ({ group: 'committed' as const, file, twice: uncommitted.has(file.path) })),
  ]
  return rows.sort((a, b) => a.file.path.localeCompare(b.file.path) || (a.group === 'uncommitted' ? -1 : 1))
}

// What a repo with nothing to review says, and what fills it.
export function noChanges(state: Pick<RepoState, 'base'>): ExtensionView {
  const since = state.base ? `since ${state.base}, committed or not` : 'since the last commit'
  return {
    type: 'empty',
    title: 'No changes yet',
    text: `Nothing has changed ${since}. When an agent edits files here, they show up to read, tick off and comment on.`,
  }
}

// How much a checkout changed: its files, each counted once though changed both committed and since, and its lines.
export function totalsOf(state: Pick<RepoState, 'uncommitted' | 'committed'>) {
  const all = [...state.uncommitted, ...state.committed]
  return {
    files: new Set(all.map((f) => f.path)).size,
    added: all.reduce((n, f) => n + (f.added ?? 0), 0),
    removed: all.reduce((n, f) => n + (f.removed ?? 0), 0),
  }
}

// Where a checkout stands, in a few plain words, only when it matters to the user: no branch, commits nobody else has
// yet, or commits on the remote it hasn't got.
export function standingOf(state: RepoState): string[] {
  const words: string[] = []
  if (state.detached) words.push('no branch')
  const { upstream, ahead, behind } = state
  if (upstream) {
    if (ahead) words.push('not pushed')
    if (behind) words.push(`behind by ${plural(behind, 'commit')}`)
  } else if (state.remote && state.branch && state.branch !== 'HEAD' && state.committed.length) {
    words.push('not pushed')
  }
  return words
}

// The git details the status line leaves out, as one short line under it: the branch, what changes count against,
// and its remote when it's up to date with it (the status line says when it's ahead or behind).
export function whereText(state: RepoState): string {
  const words: string[] = []
  if (state.detached) words.push(`No branch, at ${state.detached}`)
  else if (state.branch) words.push(`On ${state.branch}${state.target.checkout ? '' : ' in the folder itself'}`)
  if (state.base) words.push(`from ${state.base}`)
  const { upstream, ahead, behind } = state
  if (upstream && !ahead && !behind) words.push(`up to date with ${upstream}`)
  return words.join(' · ')
}

// The read ticks, counted over the files a panel lists.
const readOf = (state: RepoState) => {
  const files = [...state.uncommitted.slice(0, FILES_MAX), ...state.committed.slice(0, FILES_MAX)]
  return { read: files.filter((f) => f.viewed).length, of: files.length }
}

// The base's short name, for "3 commits ahead of main".
const baseName = (base: string) => base.replace(/^(refs\/)?(remotes\/)?origin\//, '')

// What a checkout with no changed files says first: how far its branch is ahead of what it's counted against, nothing
// when its pull request (on the line below) says the rest, else "No changes". Never "No changes" beside an open pull
// request or a branch with commits of its own.
function nothingChangedWords(state: RepoState): string[] {
  if (state.aheadOfBase && state.base) return [`${plural(state.aheadOfBase, 'commit')} ahead of ${baseName(state.base)}`]
  if (shownPr(state.pr)) return []
  return ['No changes']
}

// A checkout's one status line: how much changed, where it stands when that matters, and how much the user has read.
export function statusLine(state: RepoState): string {
  const { files, added, removed } = totalsOf(state)
  if (!files) return [...nothingChangedWords(state), ...standingOf(state)].join(' · ')
  const { read, of } = readOf(state)
  return [`${plural(files, 'file')} changed`, `+${added} −${removed}`, ...standingOf(state), ...(read ? [`${read} of ${of} read`] : [])].join(' · ')
}

const PR_WORDS: Record<string, string> = { OPEN: 'open', MERGED: 'merged', CLOSED: 'closed', DRAFT: 'draft' }

// The pull request worth a line: an open one, or one just merged (its checkout goes at the next cleanup). A closed one
// isn't: gh still finds the branch's last PR after it's closed, and a line pointing at a dead PR only misleads.
export const shownPr = (pr: PrStatus | undefined) => (pr && pr.state !== 'CLOSED' ? pr : undefined)

// The pull request, in words: "Pull request #763 · open · checks passing".
export function prText(pr: PrStatus) {
  const state = PR_WORDS[pr.state] ?? pr.state.toLowerCase()
  const checks = pr.checks ? [`checks ${pr.checks}`] : []
  return [`Pull request #${pr.number}`, ...(state ? [state] : []), ...checks].join(' · ')
}

// A subagent's work, as the first mark on its block: whether it waits for the user, in a word or two.
const STANDS: Record<NonNullable<Target['stands']>, NonNullable<ExtensionListItem['badges']>[number]> = {
  review: { text: 'waiting for your review', tone: 'accent' },
  working: { text: 'still working', tone: 'muted' },
  kept: { text: 'kept for later', tone: 'faint' },
}

// What to do with a finished subagent's work, said once in the pop-out under its status, not on hover.
const DECIDE = {
  review: 'Merge, Squash, Keep or Discard it under its report in the chat.',
  kept: 'Merge, Squash or Discard it under its report in the chat.',
}

// What needs the user, as marks on a checkout's header: a subagent's work waiting for review, comments not sent yet
// and problems the checks found.
function marksOf(comments: number, problems: Pick<Problem, 'severity'>[] = [], checking = false, stands?: Target['stands']): NonNullable<ExtensionListItem['badges']> {
  const badges: NonNullable<ExtensionListItem['badges']> = stands ? [STANDS[stands]] : []
  if (comments) badges.push({ text: plural(comments, 'comment'), tone: 'accent', hint: 'Not sent yet' })
  if (problems.length) badges.push({ text: countText(problems), tone: toneOf(problems), hint: 'Found by the checks' })
  if (checking) badges.push({ text: 'checking', tone: 'muted' })
  return badges
}

// A checkout's title, and its hint only when the title cuts a subagent's name short.
const titleOf = (target: Target) => ({ title: target.label ?? basename(target.folder), ...(target.about && { hint: target.about }) })

// The review's head, as a pull request's: the checkout's name, what needs the user and how big it is in one line, the
// git details under it, and its pull request.
export function checkoutHead(state: RepoState, options: { comments?: number; problems?: Pick<Problem, 'severity'>[]; checking?: boolean; commits?: number } = {}): ExtensionView[] {
  const { title } = titleOf(state.target)
  const marks = marksOf(options.comments ?? 0, options.problems, options.checking, state.target.stands)
  const { files, added, removed } = totalsOf(state)
  const size = files ? [`${plural(files, 'file')} changed`, `+${added} −${removed}`] : nothingChangedWords(state)
  const line = [...size, ...(options.commits ? [plural(options.commits, 'commit')] : []), ...standingOf(state)].join(' · ')
  const where = whereText(state)
  const pr = shownPr(state.pr)
  return [
    { type: 'heading', text: title },
    { type: 'row', children: [...marks.map((m): ExtensionView => ({ type: 'badge', text: m.text, tone: m.tone ?? 'muted' })), ...(line ? [{ type: 'text' as const, text: line, tone: 'muted' as const, small: true }] : [])] },
    ...(where ? [{ type: 'text' as const, text: where, tone: 'faint' as const, small: true }] : []),
    ...(pr ? [{ type: 'link' as const, text: prText(pr), url: pr.url }] : []),
  ]
}

// What to do with a subagent's finished work, for its review's Overview.
export const decideOf = (target: Pick<Target, 'stands'>) => (target.stands && target.stands !== 'working' ? DECIDE[target.stands] : undefined)

// The tab's card for a checkout: its name and marks, one status line and its pull request. The tab is a summary: the
// whole card is one button that opens the checkout's files and diffs in the pop-out, where they're read, ticked off and
// commented on. Each is a section of its own, so a space with several checkouts reads as separate blocks. What the
// card has no paragraph on hover: its name, marks and status line are on it, and the rest (the folder, the branch, what
// each mark means) is in the pop-out it opens. Its title's hint is only a subagent's whole name, when the title is shorter.
export function checkoutSection(state: RepoState, options: { comments?: ReviewComment[]; checks?: RepoChecks } = {}): Extract<ExtensionView, { type: 'section' }> {
  const { target } = state
  const { title, hint } = titleOf(target)
  if (state.error) return { type: 'section', title, ...(hint && { hint }), children: [{ type: 'text', text: state.error, tone: 'error', small: true }] }
  const comments = (options.comments ?? []).filter((c) => c.path === target.path)
  const checks = options.checks ?? {}
  const problems = checks.progress ? [] : (checks.results?.problems ?? [])
  const badges = marksOf(comments.length, problems, !!checks.progress, target.stands)
  const pr = shownPr(state.pr)
  const status = statusLine(state)
  return {
    type: 'section',
    title,
    ...(hint && { hint }),
    ...(badges.length && { badges }),
    action: { name: 'popout', value: { path: target.path } },
    popup: REVIEW,
    children: [
      ...(status ? [{ type: 'text' as const, text: status, tone: 'muted' as const, small: true }] : []),
      ...(pr ? [{ type: 'text' as const, text: prText(pr), tone: 'muted' as const, small: true }] : []),
    ],
  }
}

// path → numstat line, and HEAD: enough to tell which files a turn touched.
type Snapshot = { head?: string; files: Map<string, string> }

async function snapshot(run: Run, path: string): Promise<Snapshot> {
  const head = await tryGit(run, path, ['rev-parse', 'HEAD'])
  const files = new Map<string, string>()
  const tracked = head ? await git(run, path, ['diff', '--numstat', '--no-renames', 'HEAD']).catch(() => '') : ''
  for (const f of parseNumstat(tracked)) files.set(f.path, `${f.added}/${f.removed}/${f.binary ?? ''}`)
  const untracked = await git(run, path, ['ls-files', '--others', '--exclude-standard']).catch(() => '')
  for (const file of untracked.split('\n').filter(Boolean)) files.set(file, 'new')
  return { ...(head && { head }), files }
}

async function changedSince(run: Run, path: string, before: Snapshot, after: Snapshot) {
  const changed = new Set<string>()
  if (before.head && after.head && before.head !== after.head) {
    const range = [before.head, after.head]
    const committed = await git(run, path, ['diff', '--name-only', '--no-renames', ...range]).catch(() => '')
    committed.split('\n').filter(Boolean).forEach((file) => changed.add(file))
  }
  for (const [file, line] of after.files) if (before.files.get(file) !== line) changed.add(file)
  for (const file of before.files.keys()) if (!after.files.has(file)) changed.add(file)
  return changed.size
}

export function noteText(counts: { branch: string; files: number }[]) {
  const changed = counts.filter((c) => c.files > 0)
  if (!changed.length) return undefined
  const [first, ...rest] = changed
  const others = rest.map((c) => `${c.files} on ${c.branch}`)
  return [`${plural(first!.files, 'file')} changed on ${first!.branch}`, ...others].join(', ')
}

export function createGitExtension(options: { now?: () => number } = {}): Extension {
  const now = options.now ?? Date.now
  // Per chat, what its Git pop-out reviews (CheckoutOpen), and per panel the file diffs it last showed by section
  // key, which a comment's line indexes refer to.
  const checkoutOpen = new Map<string, CheckoutOpen>()
  const shownDiffs = new Map<string, { path: string; diffs: Map<string, string> }>()
  // A checkout's committed diff, by its fork point and HEAD: commits never change, so it's read once.
  const committedDiffs = new Map<string, Promise<Map<string, string>>>()
  const prs = new Map<string, { at: number; status?: PrStatus }>()
  const before = new Map<string, Map<string, Snapshot>>()
  const shownStates = new Map<string, RepoState[]>()
  const reuse = new Set<string>()
  // Per chat, its running shell commands and edits.
  const writing = new Map<string, Set<string>>()
  // Per space (keyed by liveKeyOf): when its tabs were last drawn for its agents' work, the redraw waiting if one is,
  // and the chats and repos it's for.
  type Live = { at: number; timer?: ReturnType<typeof setTimeout>; chats: Set<string>; paths: Set<string> }
  const live = new Map<string, Live>()
  // Per repo, the state last read, keyed by readKeyOf: every chat and panel showing that repo draws from one read.
  const reads = new Map<string, { at: number; state: Promise<RepoState> }>()
  // Per repo and branch, the reads that rarely change (rare-reads.ts): kept until git's files change, Refresh, or an
  // agent's git or gh command in the repo ends.
  const rare: RareCache = new Map()
  // Per chat, its running shell commands that call git or gh.
  const gitting = new Map<string, Set<string>>()
  // Per space, its checks running: each repo's tools' progress, and how to stop them all.
  const checkRuns = new Map<string, { stop: () => void; progress: Map<string, RepoChecks['progress']>; names: Map<string, string[]> }>()
  // Comments deleted lately, by id, with where they stood, so Undo can put one back.
  const removed = new Map<string, { comment: ReviewComment; index: number }>()
  // Per chat, the file a link in it opened in the pop-out, until the user picks another there.
  const linked = new Map<string, LinkedFile>()
  let links = 0
  // Per repo folder, its branches as stacks, kept until a ref moves (stacks.ts): shared by every tab of every chat.
  const stackCache: StackCache = new Map()

  // The tab's Branches part: each git folder of the space once, read from the space's own copy of it. A subagent's tab
  // shows only its own copy, so it has none. Branches git can't read are left out, not shown as an error: the
  // checkout's card above already says what's wrong.
  // Per repo, its open pull requests from gh, an optional extra read in the background (gh-extras.ts).
  const prLists = createPrLists(checksOf, now, PR_TTL_MS)
  // When gh answers with something new, the chat's tab and pop-out draw again; the tab from the state it showed.
  const prsFor = (host: ExtensionHost, chatId: string, repo: string) =>
    prLists.prsOf(host.run, repo, () => {
      if (!host.chat(chatId)) return
      reuse.add(keyOf(chatId, PANEL))
      host.refresh(chatId)
    })
  // A branch's name in words: its pull request's title when gh found one, else its newest commit's.
  const titleWith = (prs: Map<string, BranchPr> | undefined) => (b: Branch) => prs?.get(b.name)?.title || b.subject || b.name

  const branchesFor = async (host: ExtensionHost, chatId: string, states: RepoState[]): Promise<ExtensionView[]> => {
    const own = new Map<string, RepoState>()
    for (const s of states) if (!s.target.stands && !s.error && !own.has(s.target.folder)) own.set(s.target.folder, s)
    // A lone branch checked out in a folder that has a card above (the space's or a subagent's) isn't listed twice.
    const hidden = new Set(states.map((s) => s.target.path))
    const several = own.size > 1
    const parts = await Promise.all(
      [...own.values()].map((s) =>
        cachedStacks(host.run, s.target.path, stackCache).then(
          (stacks) => {
            // gh only for a repo that has branches to show.
            const prs = groupsOf(stacks, hidden).length ? prsFor(host, chatId, s.target.path) : undefined
            return branchesView(stacks, {
              hidden,
              title: titleWith(prs),
              badges: (group) => needALook(group, prs),
              ...(several && { repo: basename(s.target.folder) }),
              open: (group) => ({ action: { name: 'stack', value: { repo: s.target.path, group: group.key } }, popup: STACKS }),
            })
          },
          () => [],
        ),
      ),
    )
    return parts.flat()
  }

  // Per chat, the stack its pop-out shows: the repo it was read from, the card's group, the branch picked (none: a
  // stack's Whole stack), whether the user opened the folded middle of a long run, and the branch's review: its tab,
  // the commit picked in Commits, the user's folds in Files and the file to scroll to there.
  type StackOpen = {
    repo: string
    group: string
    branch?: string
    opened?: boolean
    // The user picked Whole stack: a narrow pop-out shows it, as it shows a picked branch.
    whole?: boolean
    tab?: ReviewTab
    commit?: string
    folds?: Map<string, boolean>
    goTo?: { file: string; key: string }
  }
  const stackOpen = new Map<string, StackOpen>()
  const branchReads = createBranchReads()
  let goTos = 0

  // The group a pop-out shows, as the tab drew it. A branch merged or deleted since leaves its group; the pop-out then
  // shows the group the chosen branch is in now, if it's still anywhere.
  const groupFor = (host: ExtensionHost, chatId: string, open: StackOpen, stacks: RepoStacks): BranchGroup | undefined => {
    const groups = groupsOf(stacks, new Set(targetsOf(host, chatId).map((t) => t.path)))
    return groups.find((g) => g.key === open.group) ?? (open.branch ? groups.find((g) => g.branches.some((b) => b.name === open.branch)) : undefined)
  }

  // An agent is working in the chat's space: its lead or any subagent isn't idle. Try it waits for them.
  const spaceBusy = (host: ExtensionHost, chatId: string) => {
    const space = host.space(chatId)
    if (!space) return false
    return host.chats().some((c) => (c.id === space.id || c.parentId === space.id) && c.status !== 'idle')
  }

  const messageOf = (error: unknown, repo: string) => ({ error: errorText(error instanceof Error ? error.message : String(error), repo) })

  // A branch's commits and files, counted from the branch below it.
  const readsOf = (repo: string, stacks: RepoStacks, branch: Branch, run: ExtensionHost['run']) => {
    const below = belowOf(stacks, branch)
    return (below || branch.merged ? branchReads.reads(run, repo, below, branch.tip) : Promise.reject(new Error('no main branch to count from'))).catch((error: unknown) =>
      messageOf(error, repo),
    )
  }

  // What a branch needs before it goes in: whether it clashes with the one below, its pull request's checks, pushed.
  const statusOf = async (run: ExtensionHost['run'], repo: string, stacks: RepoStacks, branch: Branch, prs: Map<string, BranchPr> | undefined) => {
    const below = belowOf(stacks, branch)
    const clash = below && !branch.merged ? await branchReads.clash(run, repo, below, branch.tip) : undefined
    const pr = prs?.get(branch.name)
    return branchStatus(branch, { ...(clash !== undefined && { clash }), ...(pr && { pr }), below: branch.parent ?? stacks.baseName, ...(stacks.baseName && { baseName: stacks.baseName }) })
  }

  // The stack's overview: each branch's size and status, read a few at a time, for the top STACK_READ_MAX.
  const stackRows = async (host: ExtensionHost, repo: string, stacks: RepoStacks, group: BranchGroup, prs: Map<string, BranchPr> | undefined): Promise<StackRow[]> => {
    const rows: StackRow[] = group.branches.map((branch) => ({ branch }))
    const todo = rows.slice(0, STACK_READ_MAX)
    let next = 0
    const worker = async () => {
      while (next < todo.length) {
        const row = todo[next++]!
        const reads = await readsOf(repo, stacks, row.branch, host.run)
        if (!('error' in reads)) row.reads = reads
        row.status = await statusOf(host.run, repo, stacks, row.branch, prs)
      }
    }
    await Promise.all(Array.from({ length: 6 }, worker))
    return rows
  }

  const stackPanel = async (host: ExtensionHost, chat: ChatDetail): Promise<ExtensionView> => {
    const open = stackOpen.get(chat.id)
    const gone: ExtensionView = { type: 'empty', title: 'Nothing to show', text: 'Open a stack from the Git tab to see its branches here.' }
    if (!open) return gone
    let stacks: RepoStacks
    try {
      stacks = await cachedStacks(host.run, open.repo, stackCache)
    } catch (error) {
      return { type: 'empty', title: 'Couldn’t read the branches', text: errorText(error instanceof Error ? error.message : String(error), open.repo) }
    }
    const group = groupFor(host, chat.id, open, stacks)
    if (!group) return { type: 'empty', title: 'These branches are gone', text: 'They were merged or deleted since. The Git tab shows what’s left.' }
    open.group = group.key
    const prs = prsFor(host, chat.id, open.repo)
    const title = titleWith(prs)
    const chosen = group.branches.find((b) => b.name === open.branch)
    // A stack opens on its Whole stack until the user picks a branch; anything else on its branch here, or its newest.
    const whole = group.kind === 'stack' && !chosen
    const branch = chosen ?? group.branches.find((b) => b.here) ?? group.branches[0]!
    const side = branchSide(group, whole ? undefined : branch.name, !!open.opened, {
      title,
      badges: (b) => {
        const pr = prs?.get(b.name)
        return pr ? [prBadge(pr)] : []
      },
      ...(group.kind === 'stack' && { lead: wholeStackRow(group, whole) }),
    })
    if (whole) {
      const rows = await stackRows(host, open.repo, stacks, group, prs)
      const main = stackOverview(group, rows, { title, pr: (b) => prs?.get(b.name), ...(stacks.baseName && { baseName: stacks.baseName }) })
      return { type: 'split', open: !!open.whole, side, main }
    }
    // The user picked a branch: a narrow pop-out shows it, with Back to the list. Else the list comes first.
    const picked = !!chosen
    const below = belowOf(stacks, branch)
    const tab = open.tab ?? 'overview'
    const reads = await readsOf(open.repo, stacks, branch, host.run)
    const status = await statusOf(host.run, open.repo, stacks, branch, prs)
    const ok = 'error' in reads ? undefined : reads
    // Files and the read count need the whole diff; Commits needs only the picked commit's.
    const diffs = ok && below && tab !== 'commits' ? await branchReads.diffs(host.run, open.repo, below, branch.tip).catch((error: unknown) => messageOf(error, open.repo)) : undefined
    const storage = storageOf(host, chat.id)
    const diffMap = diffs && !('error' in diffs) ? diffs : undefined
    const read = viewedFiles(storage ? loadBranchViewed(storage) : {}, open.repo, branch.name, diffMap)
    let body: ExtensionView[]
    if (!ok) body = [{ type: 'text', text: `Couldn’t read the branch: ${(reads as { error: string }).error}`, tone: 'error', small: true }]
    else if (!ok.commits.length && !ok.files.length) body = [{ type: 'empty', text: branch.merged ? 'Its work is already in the main branch.' : 'It adds nothing yet.' }]
    else if (tab === 'files') body = filesView(ok, { repo: open.repo, branch, diffs, read, folds: open.folds ?? new Map(), ...(open.goTo && { goTo: open.goTo }) })
    else if (tab === 'commits') {
      const sha = ok.commits.find((c) => c.sha === open.commit)?.sha ?? ok.commits[0]?.sha
      const diff = sha ? await branchReads.commit(host.run, open.repo, sha).catch((error: unknown) => messageOf(error, open.repo)) : undefined
      body = commitsView(ok, sha, diff)
    } else body = overviewView(ok, { status, summary: summaryOf(ok.commits), stands: standsText(branch, stacks), read })
    const main: ExtensionView = {
      type: 'stack',
      gap: 'normal',
      children: [
        { type: 'heading', text: title(branch) },
        statusRow(status, ok),
        { type: 'text', text: branch.name, mono: true, small: true, copy: true },
        ...prLine(branch, prs),
        { type: 'row', justify: 'between', children: [tabsView(tab, ok), { type: 'row', children: branchActions(branch, stacks, open.repo, spaceBusy(host, chat.id)) }] },
        ...body,
      ],
    }
    return { type: 'split', open: picked, side, main }
  }

  const stackAction = async (action: ExtensionAction, chat: ChatDetail, host: ExtensionHost) => {
    // Only the pop-out changes: the tab draws from what it last showed.
    const redraw = () => {
      reuse.add(keyOf(chat.id, PANEL))
      host.refresh(chat.id)
    }
    const value = action.value
    if (action.name === 'stack') {
      const { repo, group } = (value ?? {}) as { repo?: unknown; group?: unknown }
      if (typeof repo !== 'string' || typeof group !== 'string') return
      stackOpen.set(chat.id, { repo, group })
      return
    }
    const open = stackOpen.get(chat.id)
    if (!open) return
    // The branch the pop-out shows now, and its reads, for the actions that need them.
    const shown = async () => {
      const stacks = await cachedStacks(host.run, open.repo, stackCache)
      const group = groupFor(host, chat.id, open, stacks)
      const branch = group?.branches.find((b) => b.name === open.branch) ?? group?.branches.find((b) => b.here) ?? group?.branches[0]
      const below = branch && belowOf(stacks, branch)
      const reads = branch ? await readsOf(open.repo, stacks, branch, host.run) : undefined
      return { branch, below, reads: reads && !('error' in reads) ? reads : undefined }
    }
    if (action.name === 'stack-branch' && typeof value === 'string') {
      stackOpen.set(chat.id, { repo: open.repo, group: open.group, branch: value, ...(open.opened && { opened: true }), ...(open.tab && { tab: open.tab }) })
      redraw()
    } else if (action.name === WHOLE_STACK) {
      stackOpen.set(chat.id, { repo: open.repo, group: open.group, whole: true, ...(open.opened && { opened: true }), ...(open.tab && { tab: open.tab }) })
      redraw()
    } else if (action.name === 'stack-more') {
      open.opened = true
      redraw()
    } else if (action.name === 'stack-tab' && REVIEW_TABS.includes(value as ReviewTab)) {
      open.tab = value as ReviewTab
      open.goTo = undefined
      redraw()
    } else if ((action.name === 'stack-goto' || action.name === 'stack-file') && typeof value === 'string') {
      // A file in Overview: Files, scrolled to it, open.
      open.tab = 'files'
      open.goTo = { file: value, key: `${value}\n${++goTos}` }
      ;(open.folds ??= new Map()).set(value, true)
      redraw()
    } else if (action.name === 'stack-fold') {
      const { key, open: unfolded } = (value ?? {}) as { key?: unknown; open?: unknown }
      if (typeof key !== 'string' || typeof unfolded !== 'boolean') return
      ;(open.folds ??= new Map()).set(key, unfolded)
      // A file folded in place needs no redraw; one opened past the budget needs its diff.
      if (unfolded) redraw()
    } else if (action.name === 'stack-fold-all' && typeof value === 'boolean') {
      const { reads } = await shown()
      open.folds = new Map((reads?.files ?? []).map((f) => [f.path, !value]))
      open.goTo = undefined
      redraw()
    } else if (action.name === 'stack-viewed' && typeof value === 'string') {
      const storage = storageOf(host, chat.id)
      const { branch, below } = await shown()
      if (!storage || !branch || !below) return
      const diff = (await branchReads.diffs(host.run, open.repo, below, branch.tip)).get(value)
      if (diff === undefined) return
      const viewed = loadBranchViewed(storage)
      const id = branchViewKey(open.repo, branch.name, value)
      if (viewed[id] === fingerprintOf(diff)) delete viewed[id]
      else viewed[id] = fingerprintOf(diff)
      saveBranchViewed(storage, viewed)
      // Ticked, it folds away; unticked, it opens again: the user's own fold for it gives way.
      open.folds?.delete(value)
      if (open.goTo?.file === value) open.goTo = undefined
      redraw()
    } else if (action.name === 'stack-commit' && typeof value === 'string') {
      open.commit = value
      redraw()
    } else if (['stack-try', 'stack-delete', 'stack-terminal', 'stack-main'].includes(action.name)) {
      const stacks = await cachedStacks(host.run, open.repo, stackCache)
      const branch = typeof value === 'string' ? stacks.byName.get(value) : undefined
      if (action.name === 'stack-terminal') return host.openTerminal(branch?.worktree ?? open.repo)
      // What git said no to shows as Kothar's notice; the folder is as it was.
      if (action.name === 'stack-main') await backToMain(host.run, open.repo, stacks.baseName ?? 'main', spaceBusy(host, chat.id))
      else if (!branch) throw new Error('That branch is gone. The pop-out shows what’s left')
      else if (action.name === 'stack-try') await tryIt(host.run, open.repo, branch, spaceBusy(host, chat.id))
      else {
        await deleteBranch(host.run, open.repo, branch, stacks.baseName)
        open.branch = undefined
        open.goTo = undefined
        open.folds = undefined
      }
      // The folder's branch or the repo's branches changed: every tab showing the repo reads it again.
      stackCache.delete(open.repo)
      forgetPath(open.repo)
      forgetRare(open.repo)
      host.refresh(chat.id)
    }
  }

  // The Git pop-out: the space's checkouts down the side, and the one picked reviewed as a pull request is, in
  // Overview, Files changed and Commits (checkout-review.ts). Every card of the tab opens it on its own checkout.
  const reviewPanel = async (host: ExtensionHost, chat: ChatDetail): Promise<ExtensionView> => {
    const key = keyOf(chat.id, REVIEW)
    const { states, whitespace } = await panelState(host, chat, REVIEW)
    const comments = commentsFor(host, chat.id, states)
    const { checks, running } = await checksNow(host, chat.id, states)
    const open = checkoutOpen.get(chat.id) ?? {}
    const state = states.find((s) => s.target.path === open.path) ?? states.find((s) => totalsOf(s).files > 0) ?? states[0]
    if (state) checkoutOpen.set(chat.id, { ...open, path: state.target.path })
    const problemsOf = (s: RepoState) => {
      const c = checks.get(s.target.path)
      return c?.progress ? [] : (c?.results?.problems ?? [])
    }
    // As every library popup's side list: the one main action, then the rarer ones in ⋯, Refresh as an icon; then the
    // checkouts, each with its status line.
    const side: ExtensionView = {
      type: 'stack',
      gap: 'normal',
      children: [
        { type: 'row', justify: 'between', children: [{ type: 'row', children: sendButton(comments.length) }, { type: 'row', children: [refreshButton, moreMenu(running, whitespace)] }] },
        {
          type: 'list',
          label: 'Checkouts',
          items: states.map((s): ExtensionListItem => {
            const { title, hint } = titleOf(s.target)
            const badges = marksOf(comments.filter((c) => c.path === s.target.path).length, problemsOf(s), !!checks.get(s.target.path)?.progress, s.target.stands)
            return {
              key: s.target.path,
              label: title,
              wrap: true,
              ...(hint && { hint }),
              description: s.error ?? statusLine(s),
              ...(badges.length && { badges }),
              selected: s === state,
              action: { name: 'checkout', value: s.target.path },
            }
          }),
        },
      ],
    }
    const picked = !!open.path
    if (!state) return { type: 'split', side, main: { type: 'empty', title: 'No changes', text: 'Nothing has changed in this space’s git folders.' } }
    const { path } = state.target
    // A file link opened a file with no changes: it shows as it is.
    const link = linked.get(chat.id)
    const rows = filesOf(state)
    if (link && link.path === path && !rows.some((r) => r.file.path === link.file)) {
      return { type: 'split', side, open: true, main: unchangedFileView(link, state.target.label ?? basename(state.target.folder)) }
    }
    if (state.error) return { type: 'split', side, open: picked, main: { type: 'stack', gap: 'normal', children: [...checkoutHead(state), { type: 'text', text: state.error, tone: 'error', small: true }] } }
    // Its own commits: from where its work starts (a subagent's own start) to HEAD.
    const own = state.forkPoint && state.head && state.committed.length ? await branchReads.reads(host.run, path, state.forkPoint, state.head).catch(() => undefined) : undefined
    const commits = own?.commits ?? []
    const commitCount = commits.length + (own?.more ?? 0)
    const tab: ReviewTab = open.tab === 'commits' && !commits.length ? 'overview' : (open.tab ?? 'overview')
    const c = checks.get(path) ?? {}
    const changedFiles = new Set(rows.map((r) => r.file.path))
    const { byFile, elsewhere } = splitProblems(c.progress ? undefined : c.results, changedFiles)
    const inChanged = [...byFile.values()].reduce((n, list) => n + list.length, 0)
    const diffs = tab === 'files' ? await readReviewDiffs(host, state, rows, whitespace) : undefined
    if (diffs && !('error' in diffs)) shownDiffs.set(key, { path, diffs })
    else if (tab === 'files') shownDiffs.delete(key)
    const sha = tab === 'commits' ? (commits.find((x) => x.sha === open.commit)?.sha ?? commits[0]?.sha) : undefined
    const commitDiff = sha ? await branchReads.commit(host.run, path, sha).catch((error: unknown) => messageOf(error, path)) : undefined
    const line = link && link.path === path && link.line ? rows.find((r) => r.file.path === link.file) : undefined
    const body = checkoutBody({
      path,
      tab,
      rows,
      more: Math.max(0, state.uncommitted.length - FILES_MAX) + Math.max(0, state.committed.length - FILES_MAX),
      commits,
      moreCommits: own?.more ?? 0,
      summary: summaryOf(commits),
      ...(decideOf(state.target) && { decide: decideOf(state.target) }),
      checks: [...checksView(path, c, inChanged), ...elsewhereView(path, elsewhere, c.stale)],
      problems: byFile,
      stale: !!c.stale,
      comments: comments.filter((x) => x.path === path),
      diffs,
      folds: open.folds ?? new Map(),
      ...(open.goTo && { goTo: open.goTo }),
      ...(line && link?.line && { line: { file: sectionKeyOf(line.group, line.file.path), key: link.key, line: link.line } }),
      onDisk: (file) => existsSync(join(path, file)),
      ...(sha && { commit: { sha, diff: commitDiff } }),
      empty: noChanges(state),
    })
    const main: ExtensionView = {
      type: 'stack',
      gap: 'normal',
      children: [
        ...checkoutHead(state, { comments: comments.filter((x) => x.path === path).length, problems: problemsOf(state), checking: !!c.progress, commits: commitCount }),
        ...(rows.length || commits.length ? [checkoutTabs(tab, totalsOf(state).files, commitCount)] : []),
        ...body,
      ],
    }
    return { type: 'split', side, open: picked, main }
  }

  const spaceIdOf = (host: ExtensionHost, chatId: string) => host.space(chatId)?.id

  // Draws every panel of the space again from what they last showed, without reading git: for a run's progress.
  const redrawChecks = (host: ExtensionHost, chatId: string) => redrawSpace(host, chatId)

  // Runs the checks of every repo the chat's panels show (or only path's), one repo after another. Results go to the
  // space's storage as each repo finishes; Stop ends the run with what it has.
  const startChecks = (host: ExtensionHost, chatId: string, values: ExtensionValues, only?: string) => {
    const spaceId = spaceIdOf(host, chatId)
    const storage = storageOf(host, chatId)
    if (!spaceId || !storage || checkRuns.has(spaceId)) return
    const targets = targetsOf(host, chatId).filter((t) => only === undefined || t.path === only)
    const custom = customCommands(values.checkCommands)
    const plans = targets.map((t) => ({ target: t, ...planTools(t.path, custom) }))
    let current: { stop: () => void } | undefined
    let stopped = false
    const run = {
      stop: () => {
        stopped = true
        current?.stop()
      },
      progress: new Map(plans.map((p) => [p.target.path, p.tools.map(() => undefined)] as [string, RepoChecks['progress']])),
      names: new Map(plans.map((p) => [p.target.path, p.tools.map((t) => t.name)])),
    }
    checkRuns.set(spaceId, run)
    redrawChecks(host, chatId)
    void (async () => {
      try {
        for (const plan of plans) {
          const path = plan.target.path
          const tree = await treeFingerprint(host.run, path).catch(() => undefined)
          let results: CheckResults
          if (stopped) {
            results = { at: host.now().toISOString(), tools: plan.tools.map((t): ToolOutcome => ({ name: t.name, state: 'stopped' })), problems: [], more: 0 }
          } else {
            const running = runChecks({
              spawn: host.spawn,
              root: path,
              tools: plan.tools,
              skipped: plan.skipped,
              chat: spaceId,
              now: () => host.now(),
              onProgress: (outcomes) => {
                run.progress.set(path, [...outcomes])
                redrawChecks(host, chatId)
              },
            })
            current = running
            results = { ...(await running.done), ...(tree && { tree }) }
            current = undefined
          }
          const saved = loadChecks(storage)
          saved[path] = results
          saveChecks(storage, saved)
          run.progress.delete(path)
        }
      } catch (error) {
        host.error(`Checks stopped: ${error instanceof Error ? error.message : String(error)}`)
      } finally {
        checkRuns.delete(spaceId)
        if (host.chat(chatId)) redrawChecks(host, chatId)
      }
    })()
  }

  // Each repo's checks as the panels show them: its run in progress, else its saved results. stale marks results the
  // files changed since; it reads git only for repos that have results.
  const checksFor = (host: ExtensionHost, chatId: string, states: RepoState[]) => {
    const spaceId = spaceIdOf(host, chatId)
    const storage = storageOf(host, chatId)
    const saved = storage ? loadChecks(storage) : {}
    const run = spaceId ? checkRuns.get(spaceId) : undefined
    const checks = new Map<string, RepoChecks>()
    for (const s of states) {
      const path = s.target.path
      const progress = run?.progress.get(path)
      const results = saved[path]
      checks.set(path, { ...(results && { results }), ...(progress && { progress, names: run!.names.get(path) ?? [] }) })
    }
    const stale = async () => {
      await Promise.all(
        [...checks].map(async ([path, c]) => {
          if (c.progress || c.results?.tree === undefined) return
          if ((await treeFingerprint(host.run, path).catch(() => undefined)) !== c.results.tree) c.stale = true
        }),
      )
    }
    const needsGit = [...checks.values()].some((c) => !c.progress && c.results?.tree !== undefined)
    return { checks, running: !!run, stale: needsGit ? stale : undefined }
  }
  const checksNow = async (host: ExtensionHost, chatId: string, states: RepoState[]) => {
    const found = checksFor(host, chatId, states)
    if (found.stale) await found.stale()
    return found
  }

  const refreshButton: Extract<ExtensionView, { type: 'button' }> = { type: 'button', label: 'Refresh', icon: 'refresh', variant: 'ghost', action: { name: 'refresh' } }

  // The tab's quiet Run checks (Stop checks while they run), on its title line, as the pop-out's ⋯ has them.
  const checksButton = (running: boolean): Extract<ExtensionView, { type: 'button' }> =>
    running
      ? { type: 'button', label: 'Stop checks', variant: 'ghost', action: { name: 'stop-checks' }, hint: 'Keeps what they found so far' }
      : {
          type: 'button',
          label: 'Run checks',
          variant: 'ghost',
          action: { name: 'checks' },
          hint: 'The repo’s own linters and type checkers',
        }

  // The Git pop-out's rarer actions: run or stop the checks, and whether whitespace-only changes show.
  const moreMenu = (running: boolean, hidesWhitespace: boolean): ExtensionView => ({
    type: 'menu',
    label: 'More for Git',
    items: [
      running
        ? { label: 'Stop checks', action: { name: 'stop-checks' }, hint: 'Keeps what they found so far' }
        : {
            label: 'Run checks',
            action: { name: 'checks' },
            hint: 'The repo’s own linters and type checkers',
          },
      { type: 'divider' },
      {
        label: 'Hide whitespace-only changes',
        checked: hidesWhitespace,
        action: { name: 'whitespace', value: !hidesWhitespace },
        hint: 'Like git diff -w, for this space',
      },
    ],
  })

  // Problems become review comments on their lines: one (by its index), a file's, or every changed file's of a repo.
  const commentProblems = async (host: ExtensionHost, chatId: string, key: string, path: string, pickProblem: (p: Problem, index: number) => boolean) => {
    const storage = storageOf(host, chatId)
    const state = shownStates.get(key)?.find((s) => s.target.path === path)
    const results = storage ? loadChecks(storage)[path] : undefined
    if (!storage || !state || !results) return
    const comments = loadComments(storage)
    const have = new Set(comments.map((c) => c.id))
    const diffs = new Map<string, ReturnType<typeof diffRows>>()
    for (const [index, p] of results.problems.entries()) {
      if (!pickProblem(p, index)) continue
      const group: Group | undefined = state.uncommitted.some((f) => f.path === p.file) ? 'uncommitted' : state.committed.some((f) => f.path === p.file) ? 'committed' : undefined
      if (!group) continue
      if (!diffs.has(`${group}:${p.file}`)) {
        const text = await diffOf(host.run, state, group, p.file).catch(() => '')
        diffs.set(`${group}:${p.file}`, diffRows(text))
      }
      let lines: string[] = []
      try {
        lines = readFileSync(join(path, p.file), 'utf8').split('\n')
      } catch {}
      const comment = problemComment({ path, group }, p, diffs.get(`${group}:${p.file}`)!, lines, host.now().toISOString())
      if (have.has(comment.id)) continue
      have.add(comment.id)
      comments.push(comment)
    }
    saveComments(storage, comments)
    redrawSpace(host, chatId)
  }

  const prFor = (run: Run, path: string) => async (branch: string) => {
    const key = `${path}\n${branch}`
    const cached = prs.get(key)
    if (cached && now() - cached.at < PR_TTL_MS) return cached.status
    const status = await prOf(run, path, branch)
    prs.set(key, { at: now(), ...(status && { status }) })
    return status
  }
  // Drops what's kept about a repo, so its next draw reads git (and gh) again.
  const forgetPath = (path: string) => {
    for (const map of [prs, reads]) for (const key of map.keys()) if (key.startsWith(`${path}\n`)) map.delete(key)
  }
  // Refresh, a removed checkout: everything kept about the chat's repos goes, the reads that rarely change too.
  const forget = (host: ExtensionHost, chatId: string) => {
    for (const target of targetsOf(host, chatId)) {
      forgetPath(target.path)
      forgetRare(target.path)
      stackCache.delete(target.path)
      prLists.forget(target.path)
    }
  }
  const forgetRare = (path: string) => {
    for (const key of rare.keys()) if (key.startsWith(rareKeyOf(path, ''))) rare.delete(key)
  }
  const readKeyOf = (target: Target, whitespace: boolean) => `${target.path}\n${target.checkout?.from ?? ''}\n${target.checkout?.countFrom ?? ''}\n${whitespace}`
  // A repo's state for a panel: the one read lately if there is one, else a new read the next panel shares. Each panel
  // gets its own copy (it marks Read ticks on it), with its own target, whose label and hint are per chat.
  const readRepo = (host: ExtensionHost, target: Target, whitespace: boolean): Promise<RepoState> => {
    const key = readKeyOf(target, whitespace)
    let kept = reads.get(key)
    if (!kept || now() - kept.at >= LIVE_REFRESH_MS) {
      kept = { at: now(), state: repoState(host.run, target, prFor(host.run, target.path), { whitespace, rare }) }
      reads.set(key, kept)
    }
    return kept.state.then(({ target: _, ...state }) => ({ ...structuredClone(state), target }))
  }
  // Removes the space's checkouts whose branch is merged, once nothing in the space runs.
  const sweeping = new Set<string>()
  const repoSweeps = new Map<string, Promise<unknown>>()
  const sweep = async (host: ExtensionHost, chat: ChatDetail) => {
    const space = host.space(chat.id) ?? (chat.parentId === undefined ? undefined : host.space(chat.parentId))
    if (!space || sweeping.has(space.id)) return
    const idle = () => host.chats().every((c) => (c.id !== space.id && c.parentId !== space.id) || c.status === 'idle')
    if (!idle()) return
    sweeping.add(space.id)
    try {
      for (const checkout of space.checkouts) {
        if (!existsSync(checkout.path)) continue
        // One checkout git won't remove doesn't stop the others, or the turn's hook.
        const result = await cleanupCheckout(host.run, checkout, space.workDir, idle).catch(() => undefined)
        if (!result?.removed) continue
        const where = space.checkouts.length > 1 ? ` in ${basename(checkout.folder)}` : ''
        const kept = result.branchKept ? `; its branch ${result.branch} stays, since git wouldn’t delete it` : ''
        const text = `Removed the checkout of ${result.branch}${where}: ${result.reason}${kept}`
        if (host.chat(space.id)) host.note(space.id, text, { panel: PANEL })
        forget(host, space.id)
        host.refresh(space.id)
      }
      // Subagents' copies whose branch was merged outside Kothar (on GitHub, say): done, clean, and merged.
      for (const copy of await cleanupSubagentCopies(host.run, space, idle).catch(() => [])) {
        const kept = copy.branchKept ? `; its branch ${copy.branch} stays, since git wouldn’t delete it` : ''
        if (host.chat(space.id)) host.note(space.id, `Removed a subagent’s worktree of ${copy.branch}: ${copy.reason}${kept}`, { panel: PANEL })
        forgetPath(copy.path)
        forgetRare(copy.path)
        host.refresh(space.id)
      }
      // Other worktrees in the work folder, one repo at a time across spaces, since they share its worktree list.
      await Promise.all(
        [...new Set(space.checkouts.map((c) => c.folder))].map((folder) => {
          const one = { ...space, checkouts: space.checkouts.filter((c) => c.folder === folder) }
          const swept = (repoSweeps.get(folder) ?? Promise.resolve())
            .then(() => cleanupStrayWorktrees(host.run, one, idle))
            .catch(() => [])
            .finally(() => repoSweeps.get(folder) === swept && repoSweeps.delete(folder))
          repoSweeps.set(folder, swept)
          return swept
        }),
      )
    } finally {
      sweeping.delete(space.id)
    }
  }
  const cleansUp = (values: ExtensionValues) => values.cleanup === true

  // A space's lead and its subagents share one live redraw: eight subagents working in one folder read it once, not
  // eight times, and draw the lead's tab once, not once each.
  const liveKeyOf = (host: ExtensionHost, chat: ChatDetail) => host.space(chat.id)?.id ?? chat.parentId ?? chat.id
  // An agent's commit, edit or turn end shows in its own tab and its space's, also during a long turn: drawn at once,
  // then at most every LIVE_REFRESH_MS for the whole space, with the last one always drawn. The repos it may have
  // changed are read again then, once, for every tab showing them. host.refresh draws only tabs that are open.
  const changed = (host: ExtensionHost, chat: ChatDetail) => {
    const key = liveKeyOf(host, chat)
    const last = live.get(key) ?? { at: -Infinity, chats: new Set<string>(), paths: new Set<string>() }
    live.set(key, last)
    last.chats.add(chat.id)
    if (chat.parentId) last.chats.add(chat.parentId)
    for (const target of targetsOf(host, chat.id)) last.paths.add(target.path)
    if (last.timer) return
    const draw = () => {
      delete last.timer
      last.at = now()
      const { chats, paths } = last
      last.chats = new Set()
      last.paths = new Set()
      for (const path of paths) forgetPath(path)
      for (const id of chats) if (host.chat(id)) host.refresh(id)
    }
    const wait = last.at + LIVE_REFRESH_MS - now()
    if (wait <= 0) draw()
    else last.timer = setTimeout(draw, wait)
  }
  const stopLive = () => {
    for (const last of live.values()) clearTimeout(last.timer)
    live.clear()
    writing.clear()
    gitting.clear()
  }

  const keyOf = (chatId: string, panel: string) => `${chatId}\n${panel}`

  const hidesWhitespace = (host: ExtensionHost, chatId: string) => host.spaceValues(chatId).hideWhitespace === true

  // What a panel shows: every repo's state, kept from its last draw after a click that changes only what's shown.
  const panelState = async (host: ExtensionHost, chat: ChatDetail, panel: string) => {
    const key = keyOf(chat.id, panel)
    const targets = targetsOf(host, chat.id)
    const whitespace = hidesWhitespace(host, chat.id)
    const kept = reuse.delete(key) ? shownStates.get(key) : undefined
    const same = kept?.length === targets.length && kept.every((s, i) => s.target.path === targets[i]!.path)
    const states = kept && same ? kept : await Promise.all(targets.map((t) => readRepo(host, t, whitespace)))
    shownStates.set(key, states)
    const storage = storageOf(host, chat.id)
    const viewed = storage ? loadViewed(storage) : {}
    for (const state of states) [...state.uncommitted, ...state.committed].forEach((f) => delete f.viewed)
    if (storage && Object.keys(viewed).length) await markViewed(host, storage, viewed, states)
    return { states, whitespace }
  }

  // Every listed file's diff of a checkout, by section key: its committed work from where it starts (kept, as commits
  // never change), and what isn't committed yet against HEAD, new files included.
  const readReviewDiffs = async (host: ExtensionHost, state: RepoState, rows: ReviewFile[], whitespace: boolean): Promise<ReviewDiffs> => {
    const { path } = state.target
    const flags = ['-c', 'core.quotePath=false', 'diff', `-U${DIFF_CONTEXT}`, ...(whitespace ? ['-w'] : []), '--find-renames']
    try {
      const diffs = new Map<string, string>()
      const committed = rows.some((r) => r.group === 'committed') && state.forkPoint && state.head
      if (committed) {
        const id = `${path}\n${state.forkPoint}\n${state.head}\n${whitespace}`
        let read = committedDiffs.get(id)
        if (!read) {
          read = git(host.run, path, [...flags, state.forkPoint!, state.head!, '--']).then(splitDiff)
          read.catch(() => committedDiffs.get(id) === read && committedDiffs.delete(id))
          committedDiffs.set(id, read)
          if (committedDiffs.size > 32) committedDiffs.delete(committedDiffs.keys().next().value!)
        }
        for (const [file, text] of await read) diffs.set(sectionKeyOf('committed', file), text)
      }
      const tracked = rows.some((r) => r.group === 'uncommitted' && !r.file.untracked) && state.head
      if (tracked) for (const [file, text] of splitDiff(await git(host.run, path, [...flags, 'HEAD', '--']))) diffs.set(sectionKeyOf('uncommitted', file), text)
      const untracked = rows.filter((r) => r.file.untracked)
      await Promise.all(
        untracked.map(async (r) => {
          const text = await diffOf(host.run, state, 'uncommitted', r.file.path, whitespace).catch(() => undefined)
          if (text) diffs.set(sectionKeyOf('uncommitted', r.file.path), text)
        }),
      )
      return diffs
    } catch (error) {
      return { error: errorText(error instanceof Error ? error.message : String(error), path) }
    }
  }

  // Marks the files the user ticked viewed, and drops the ticks of files that changed since or left the list.
  const markViewed = async (host: ExtensionHost, storage: ExtensionStorage, viewed: Record<string, string>, states: RepoState[]) => {
    const listed = new Set(
      states.flatMap((s) => (['uncommitted', 'committed'] as const).flatMap((g) => s[g].map((f) => viewKey(s.target.path, g, f.path)))),
    )
    const gone = staleTicks(viewed, new Set(states.map((s) => s.target.path)), listed)
    for (const id of gone) delete viewed[id]
    let dropped = gone.length > 0
    for (const state of states) {
      for (const group of ['uncommitted', 'committed'] as const) {
        const ticked = state[group].filter((f) => viewed[viewKey(state.target.path, group, f.path)] !== undefined)
        if (!ticked.length) continue
        const now = await fingerprints(host.run, state.target.path, group, ticked.map((f) => f.path)).catch(() => new Map<string, string>())
        for (const f of ticked) {
          const id = viewKey(state.target.path, group, f.path)
          if (now.get(f.path) === viewed[id]) f.viewed = true
          else {
            delete viewed[id]
            dropped = true
          }
        }
      }
    }
    if (dropped) saveViewed(storage, viewed)
  }

  // Comments live in the space's folder, so the space and its workers' tabs share them.
  const storageOf = (host: ExtensionHost, chatId: string) => {
    const space = host.space(chatId)
    return space ? host.chatStorage(space.id) : undefined
  }
  // The comments on the repos this chat's panels show.
  const commentsFor = (host: ExtensionHost, chatId: string, states: RepoState[]) => {
    const storage = storageOf(host, chatId)
    if (!storage) return []
    const paths = new Set(states.map((s) => s.target.path))
    return loadComments(storage).filter((c) => paths.has(c.path))
  }
  const sendButton = (count: number): ExtensionView[] =>
    count
      ? [
          {
            type: 'button',
            label: `Send ${plural(count, 'comment')}`,
            variant: 'primary',
            action: { name: 'send' },
            hint: 'In one message to the space’s agent',
          },
        ]
      : []

  // Who the comments are about, for the message: each repo's name and branch, and the worker whose worktree it is.
  const reviewTargets = (host: ExtensionHost, chatId: string, states: RepoState[]): ReviewTarget[] => {
    const workers = host.space(chatId)?.workerCheckouts ?? []
    return states.map((s) => {
      const worker = workers.find((w) => w.path === s.target.path)
      const branch = s.detached ? undefined : s.branch
      return { path: s.target.path, repo: basename(s.target.folder), ...(branch && { branch }), ...(worker && { worker: worker.name }) }
    })
  }

  // Draws both panels of every chat in the space again: a comment shows in the tab and the pop-out, the space's and its
  // workers'.
  const redrawSpace = (host: ExtensionHost, chatId: string) => {
    const space = host.space(chatId)
    const ids = new Set([chatId, ...(space ? [space.id] : []), ...host.chats().filter((c) => space && c.parentId === space.id).map((c) => c.id)])
    for (const id of ids) {
      for (const panel of [PANEL, REVIEW]) reuse.add(keyOf(id, panel))
      if (host.chat(id)) host.refresh(id)
    }
  }

  // A file's pick from its section key, in the checkout the pop-out reviews.
  const pickOf = (value: unknown): Selected | undefined => {
    const { path, group, file } = (value ?? {}) as { path?: unknown; group?: unknown; file?: unknown }
    if (typeof path !== 'string' || typeof file !== 'string' || (group !== 'uncommitted' && group !== 'committed')) return undefined
    return { path, group, file }
  }
  const pickIn = (chatId: string, sectionKey: string | undefined): Selected | undefined => {
    const path = checkoutOpen.get(chatId)?.path ?? shownDiffs.get(keyOf(chatId, REVIEW))?.path
    const section = sectionKey ? sectionOf(sectionKey) : undefined
    return path && section ? { path, ...section } : undefined
  }

  // Opens the pop-out's review on a checkout: on its Overview, or on Files scrolled to one of its files.
  const reviewOn = (chatId: string, path: string, file?: { group: Group; file: string }) => {
    const was = checkoutOpen.get(chatId)
    const same = was?.path === path
    const next: CheckoutOpen = { path, ...(same && was?.folds && { folds: was.folds }), tab: file ? 'files' : same ? (was?.tab ?? 'overview') : 'overview' }
    if (file) {
      const section = sectionKeyOf(file.group, file.file)
      next.goTo = { file: section, key: `${section}\n${++goTos}` }
      ;(next.folds ??= new Map()).set(section, true)
    }
    checkoutOpen.set(chatId, next)
  }

  const panelAction = async (action: ExtensionAction, chat: ChatDetail, { host, values }: ExtensionContext, panel: string) => {
    const key = keyOf(chat.id, panel)
    // A file's diff actions name the file after an @ (checkout-review.ts).
    const { name, key: section } = splitAction(action.name)
    if (['open', 'review', 'popout', 'jump', 'checkout'].includes(name)) linked.delete(chat.id)
    // Only the pop-out's review changed: draw it from the state already shown.
    const redraw = () => {
      reuse.add(key)
      host.refresh(chat.id)
    }
    if (name === 'checks') {
      const only = (action.value as { path?: unknown } | null)?.path
      startChecks(host, chat.id, values, typeof only === 'string' ? only : undefined)
      return
    }
    if (name === 'whitespace') {
      host.setSpaceValue(chat.id, 'hideWhitespace', action.value === true)
      host.refresh(chat.id)
      return
    }
    if (name === 'stop-checks') {
      const spaceId = spaceIdOf(host, chat.id)
      if (spaceId) checkRuns.get(spaceId)?.stop()
      return
    }
    if (name === 'open-problem') {
      const { path, file, line } = (action.value ?? {}) as { path?: unknown; file?: unknown; line?: unknown }
      if (typeof path !== 'string' || typeof file !== 'string') return
      await host.openInEditor(chat.id, join(path, file), typeof line === 'number' && line > 0 ? line : undefined)
      return
    }
    if (name === 'problems-comment') {
      const { path, file } = (action.value ?? {}) as { path?: unknown; file?: unknown }
      if (typeof path !== 'string') return
      await commentProblems(host, chat.id, key, path, (p) => file === undefined || p.file === file)
      return
    }
    if (name === 'problem-comment') {
      const path = pickIn(chat.id, section)?.path ?? checkoutOpen.get(chat.id)?.path
      const index = Number(action.value)
      if (!path || !Number.isInteger(index)) return
      await commentProblems(host, chat.id, key, path, (_, i) => i === index)
      return
    }
    if (name === 'jump') {
      // N past a file's last problem: Files scrolls to the next file with problems (Shift+N, the previous).
      const by = (action.value as { by?: unknown } | null)?.by === -1 ? -1 : 1
      const open = checkoutOpen.get(chat.id)
      const state = shownStates.get(key)?.find((s) => s.target.path === open?.path)
      if (!open || !state) return
      const { checks } = await checksNow(host, chat.id, [state])
      const c = checks.get(state.target.path)
      if (!c?.results || c.stale) return
      const withProblems = new Set(c.results.problems.map((p) => p.file))
      const keys = filesOf(state).filter((r) => withProblems.has(r.file.path)).map((r) => sectionKeyOf(r.group, r.file.path))
      const at = keys.indexOf(open.goTo?.file ?? '')
      const next = keys[at < 0 ? (by === 1 ? 0 : keys.length - 1) : at + by]
      if (!next) return
      const pick = sectionOf(next)!
      reviewOn(chat.id, state.target.path, pick)
      redraw()
      return
    }
    if (name === 'edit') {
      const pick = pickIn(chat.id, section) ?? pickOf(action.value)
      if (!pick) return
      const line = Number((action.value as { line?: unknown } | null)?.line)
      await host.openInEditor(chat.id, join(pick.path, pick.file), Number.isInteger(line) && line > 0 ? line : undefined)
      return
    }
    if (name === 'viewed') {
      // A file's Read tick, from its section's button (its pick as the value) or V in its diff (its key in the name).
      const pick = pickOf(action.value) ?? pickIn(chat.id, section)
      const storage = storageOf(host, chat.id)
      if (!pick || !storage) return
      const viewed = loadViewed(storage)
      const id = viewKey(pick.path, pick.group, pick.file)
      if (viewed[id] !== undefined) delete viewed[id]
      else viewed[id] = (await fingerprints(host.run, pick.path, pick.group, [pick.file])).get(pick.file) ?? 'gone'
      saveViewed(storage, viewed)
      // Ticked, it folds away; unticked, it opens again: the user's own fold for it gives way.
      const open = checkoutOpen.get(chat.id)
      if (open?.path === pick.path) {
        const at = sectionKeyOf(pick.group, pick.file)
        open.folds?.delete(at)
        if (open.goTo?.file === at) open.goTo = undefined
      }
      redrawSpace(host, chat.id)
      return
    }
    if (name === 'refresh') {
      forget(host, chat.id)
      if (cleansUp(values)) await sweep(host, chat)
      // The other panel reads git again too, next time it draws.
      host.refresh(chat.id)
      return
    }
    if (name === 'popout' || name === 'checkout') {
      // A checkout's card in the tab, or its row in the pop-out's side list: the pop-out reviews it.
      const path = name === 'checkout' ? action.value : (action.value as { path?: unknown } | null)?.path
      if (typeof path !== 'string') return
      reviewOn(chat.id, path)
      redraw()
      return
    }
    if (name === 'review' || name === 'open') {
      // A file: the pop-out reviews its checkout, on Files, scrolled to it.
      const pick = pickOf(action.value)
      if (!pick) return
      reviewOn(chat.id, pick.path, pick)
      redraw()
      return
    }
    const open = checkoutOpen.get(chat.id)
    if (name === 'stack-tab' && open && REVIEW_TABS.includes(action.value as ReviewTab)) {
      open.tab = action.value as ReviewTab
      open.goTo = undefined
      redraw()
      return
    }
    if (name === 'stack-goto' && open && typeof action.value === 'string' && sectionOf(action.value)) {
      reviewOn(chat.id, open.path!, sectionOf(action.value))
      redraw()
      return
    }
    if (name === 'stack-fold' && open) {
      const { key: at, open: unfolded } = (action.value ?? {}) as { key?: unknown; open?: unknown }
      if (typeof at !== 'string' || typeof unfolded !== 'boolean') return
      ;(open.folds ??= new Map()).set(at, unfolded)
      // A file folded in place needs no redraw; one opened past the budget needs its diff.
      if (unfolded) redraw()
      return
    }
    if (name === 'stack-fold-all' && open && typeof action.value === 'boolean') {
      const state = shownStates.get(key)?.find((s) => s.target.path === open.path)
      open.folds = new Map((state ? filesOf(state) : []).map((r) => [sectionKeyOf(r.group, r.file.path), !action.value]))
      open.goTo = undefined
      redraw()
      return
    }
    if (name === 'stack-commit' && open && typeof action.value === 'string') {
      open.commit = action.value
      redraw()
      return
    }
    const storage = storageOf(host, chat.id)
    if (!storage) return
    if (name === 'comment') {
      const value = action.value as { id?: unknown; start?: unknown; end?: unknown; text?: unknown } | null
      const text = typeof value?.text === 'string' ? value.text.trim() : ''
      if (!text) return
      const comments = loadComments(storage)
      if (typeof value?.id === 'string') {
        const found = comments.find((c) => c.id === value.id)
        const gone = removed.get(value.id)
        if (!found && gone) {
          comments.splice(Math.min(gone.index, comments.length), 0, { ...gone.comment, text })
          removed.delete(value.id)
        } else if (!found) return
        else found.text = text
      } else {
        const shown = shownDiffs.get(key)
        const pick = shown && section ? sectionOf(section) : undefined
        const diff = pick && shown!.diffs.get(section!)
        if (!pick || diff === undefined) throw new Error('That diff isn’t open any more')
        const at = anchorOf(diffRows(diff), Number(value?.start), Number(value?.end))
        if (!at) throw new Error('Those lines can’t take a comment')
        const id = `c${host.now().getTime().toString(36)}${Math.random().toString(36).slice(2, 6)}`
        comments.push({ id, path: shown!.path, ...pick, ...at, text, at: host.now().toISOString() })
      }
      saveComments(storage, comments)
      redrawSpace(host, chat.id)
      return
    }
    if (action.name === 'uncomment') {
      const comments = loadComments(storage)
      const index = comments.findIndex((c) => c.id === action.value)
      if (index < 0) return
      removed.set(comments[index]!.id, { comment: comments[index]!, index })
      if (removed.size > 20) removed.delete(removed.keys().next().value!)
      const left = comments.filter((_, i) => i !== index)
      saveComments(storage, left)
      redrawSpace(host, chat.id)
      return
    }
    if (action.name === 'send') {
      const space = host.space(chat.id)
      if (!space) return
      const states = shownStates.get(key) ?? []
      const paths = new Set(states.map((s) => s.target.path))
      const all = loadComments(storage)
      const sending = all.filter((c) => paths.has(c.path))
      if (!sending.length) return
      // As the composer's Option+Enter: queued behind a running turn, else sent now. Workers' comments go to the space's
      // agent too, since a worker takes no messages; the message says whose worktree they're about.
      host.send(space.id, reviewMessage(sending, reviewTargets(host, chat.id, states)))
      storage.append(SENT_FILE, `${JSON.stringify({ at: host.now().toISOString(), comments: sending })}\n`)
      saveComments(storage, all.filter((c) => !paths.has(c.path)))
      redrawSpace(host, chat.id)
    }
  }

  return {
    id: 'git',
    name: 'Git',
    summary: 'See what changed in your project’s git folders',
    docs: 'https://kothar.sh/docs/extensions/git/',
    description:
      'A Git tab for spaces with git folders: one row a checkout, with its branch, how far it is from its upstream, ' +
      'how much changed and its pull request if gh is signed in, which opens a review of it like a pull request’s. ' +
      'Under them, the repo’s branches as stacks, each opening in a pop-out where you can try a branch or delete one.',
    enabledByDefault: true,
    settings: [
      {
        key: 'cleanup',
        label: 'Remove merged checkouts',
        description:
          'Deletes a space’s checkout and its local branch once merged; never one with uncommitted changes. After a ' +
          'turn, a checkout goes once its branch’s pull request is merged, or the branch is merged into the default ' +
          'branch and deleted on the remote. Never your own checkout or one in use by a running chat. The next message ' +
          'makes a fresh checkout. Other worktrees an agent made in the space’s work folder go too, once their branch ' +
          'is merged and deleted on the remote, and so does a finished subagent’s own worktree once its pull request is merged.',
        type: 'boolean',
        default: true,
      },
      {
        key: 'checkCommands',
        label: 'Custom check commands',
        description:
          'Run checks also runs these, one per line, with sh in the repo’s root. Any path:line:col or path:line in what ' +
          'they print becomes a problem on that line, such as from npm run lint or make check.',
        type: 'text',
        default: '',
        rows: 3,
      },
      {
        key: 'checkAfterTurn',
        label: 'Run checks after each turn',
        description: 'After a turn that changed files, the Git tab runs the checks by itself, as its Run checks button does.',
        type: 'boolean',
        default: false,
      },
    ],
    spaceSettings: [
      {
        key: 'hideWhitespace',
        label: 'Hide whitespace changes',
        description: 'Diffs in the Git tab leave out lines whose only change is whitespace, as git diff -w does.',
        type: 'boolean',
        default: false,
      },
    ],
    panels: [
      {
        id: PANEL,
        title: 'Git',
        icon: 'diff',
        shown: (chat, { host }) => chat.keepsContext && targetsOf(host, chat.id).length > 0,
        async render(chat, { host }) {
          const { states } = await panelState(host, chat, PANEL)
          const comments = commentsFor(host, chat.id, states)
          const found = checksFor(host, chat.id, states)
          if (found.stale) await found.stale()
          const { checks, running } = found
          const changed = states.some((s) => totalsOf(s).files > 0)
          // Send (primary, the next thing to do once there are comments) sits at the tab's foot, after the cards the
          // comments are on. Run checks is about the whole tab, so it's on the title line beside Refresh.
          const foot: ExtensionView[] = sendButton(comments.length)
          // Three named groups, set apart by space alone (no lines): the space's own folders, their branches as
          // stacks, newest on top, then the subagents' worktrees. Each card is a soft card of its own that opens the
          // pop-out, where the files, diffs, checks and Read ticks are.
          const card = (s: RepoState) => checkoutSection(s, { comments, checks: checks.get(s.target.path) })
          const mine = states.filter((s) => !s.target.stands)
          const theirs = states.filter((s) => s.target.stands)
          const branches = mine.length ? await branchesFor(host, chat.id, states) : []
          const group = (name: string, cards: RepoState[]): ExtensionView[] => (cards.length ? [{ type: 'stack', group: name, children: cards.map(card) }] : [])
          return {
            type: 'stack',
            gap: 'loose',
            // Run checks (Stop checks while they run) and Refresh are about the whole tab: on its title line.
            header: [...(changed || running ? [checksButton(running)] : []), refreshButton],
            children: [
              ...group(mine.length > 1 ? 'Folders' : 'Folder', mine),
              ...branches,
              ...group('Subagent worktrees', theirs),
              ...(foot.length ? [{ type: 'row' as const, justify: 'end' as const, children: foot }] : []),
            ],
          }
        },
        async onAction(action, chat, context) {
          if (action.name === 'stack') return stackAction(action, chat, context.host)
          await panelAction(action, chat, context, PANEL)
        },
      },
      {
        id: REVIEW,
        title: 'Git',
        icon: 'diff',
        placement: 'popup',
        shown: (chat, { host }) => chat.keepsContext && targetsOf(host, chat.id).length > 0,
        render: (chat, { host }) => reviewPanel(host, chat),
        async onAction(action, chat, context) {
          await panelAction(action, chat, context, REVIEW)
        },
      },
      {
        id: STACKS,
        title: 'Branches',
        icon: 'diff',
        placement: 'popup',
        shown: (chat, { host }) => chat.keepsContext && targetsOf(host, chat.id).length > 0,
        render: (chat, { host }) => stackPanel(host, chat),
        async onAction(action, chat, { host }) {
          await stackAction(action, chat, host)
        },
      },
    ],
    fileOpener: {
      label: 'Open in Git',
      panel: REVIEW,
      shown: (chat, { host }) => chat.keepsContext && targetsOf(host, chat.id).length > 0,
      // A file in one of the chat's repos opens there: its checkout's review on Files at its diff if it changed, else
      // the file as it is. Anything else, a folder included, goes to the editor.
      async open(file, chat, { host }) {
        const targets = targetsOf(host, chat.id)
        const at = repoFileOf(file.path, targets.map((t) => t.path))
        const target = at && targets.find((t) => t.path === at.path)
        if (!at || !target || !isRepo(target.path) || statSync(file.path).isDirectory()) return false
        const state = await repoState(host.run, target, prFor(host.run, target.path), { whitespace: hidesWhitespace(host, chat.id), rare })
        const group = (['uncommitted', 'committed'] as const).find((g) => state[g].some((f) => f.path === at.file))
        reviewOn(chat.id, at.path, group && { group, file: at.file })
        linked.set(chat.id, { ...at, ...(file.line && { line: file.line }), key: `link-${++links}` })
        return true
      },
    },
    async onTurnStarted({ chat }, { host }) {
      if (!chat.keepsContext || chat.worker) return
      const shots = new Map<string, Snapshot>()
      for (const target of targetsOf(host, chat.id)) shots.set(target.path, await snapshot(host.run, target.path))
      before.set(chat.id, shots)
    },
    onEvent(chat, event, { host }) {
      if (!chat.keepsContext) return
      if (event.type === 'tool.started' && (event.kind === 'shell' || event.kind === 'edit')) {
        const ids = writing.get(chat.id) ?? new Set()
        writing.set(chat.id, ids.add(event.toolId))
        // git or gh may move a branch, add a remote or set an upstream; the reads that rarely change are read again.
        if (event.kind === 'shell' && mayChangeRefs(`${event.summary}\n${JSON.stringify(event.input ?? '')}`)) {
          const git = gitting.get(chat.id) ?? new Set()
          gitting.set(chat.id, git.add(event.toolId))
        }
      } else if (event.type === 'tool.completed' && writing.get(chat.id)?.delete(event.toolId)) {
        if (gitting.get(chat.id)?.delete(event.toolId)) for (const target of targetsOf(host, chat.id)) forgetRare(target.path)
        changed(host, chat)
      }
    },
    async onTurnCompleted({ chat }, { host, values }) {
      if (!chat.keepsContext) return
      writing.delete(chat.id)
      gitting.delete(chat.id)
      const shots = before.get(chat.id)
      before.delete(chat.id)
      if (!chat.worker && shots) {
        const counts: { branch: string; files: number }[] = []
        for (const target of targetsOf(host, chat.id)) {
          const after = await snapshot(host.run, target.path)
          // A checkout made during the turn started clean, from its folder's last commit.
          const head = shots.get(target.folder)?.head
          const start = shots.get(target.path) ?? { ...(head && { head }), files: new Map() }
          const files = await changedSince(host.run, target.path, start, after)
          const current = await tryGit(host.run, target.path, ['rev-parse', '--abbrev-ref', 'HEAD'])
          counts.push({ branch: current ?? target.checkout?.branch ?? basename(target.folder), files })
        }
        const text = noteText(counts)
        if (text && host.chat(chat.id)) host.note(chat.id, text, { panel: PANEL })
        if (text && values.checkAfterTurn === true && host.chat(chat.id)) startChecks(host, chat.id, values)
      }
      // Its tab and its space's show the turn's work (and the branch's pull request is asked about again), within
      // LIVE_REFRESH_MS of the space's last redraw. A removed chat's draws only its space's.
      changed(host, chat)
      if (cleansUp(values)) await sweep(host, chat)
    },
    onChatRemoved(chat) {
      for (const panel of [PANEL, REVIEW]) {
        const key = keyOf(chat.id, panel)
        shownStates.delete(key)
        shownDiffs.delete(key)
        reuse.delete(key)
      }
      linked.delete(chat.id)
      stackOpen.delete(chat.id)
      checkoutOpen.delete(chat.id)
      before.delete(chat.id)
      writing.delete(chat.id)
      gitting.delete(chat.id)
    },
    // The core removes a deleted space's checkouts; what's cached about them goes too.
    onSpaceRemoved(space) {
      checkRuns.get(space.id)?.stop()
      for (const { path } of space.checkouts) {
        forgetPath(path)
        forgetRare(path)
      }
    },
    onStop() {
      stopLive()
      for (const run of checkRuns.values()) run.stop()
    },
  }
}

export default createGitExtension()
