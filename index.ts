import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import type {
  ChatDetail,
  Checkout,
  Extension,
  ExtensionAction,
  ExtensionContext,
  ExtensionDiffAnnotation,
  ExtensionHost,
  ExtensionListItem,
  ExtensionStorage,
  ExtensionTone,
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
import { cleanupCheckout, cleanupStrayWorktrees } from './cleanup.ts'
import { repoFileOf, unchangedFileView, type LinkedFile } from './file-links.ts'
import { annotationsOf, checksView, elsewhereView, fileProblemsView, problemComment, splitProblems, toneOf, type RepoChecks } from './problems.ts'
import { attributeKinds, DIFF_CONTEXT, fingerprints, generatedKind, loadViewed, saveViewed, staleTicks, viewKey } from './less-noise.ts'
import { mayChangeRefs, rareKeyOf, refsSignature, type RareCache, type RareReads } from './rare-reads.ts'
import {
  anchorOf,
  diffRows,
  loadComments,
  reviewMessage,
  saveComments,
  SENT_FILE,
  viewComments,
  type Group,
  type ReviewComment,
  type ReviewTarget,
} from './review.ts'

// The Changes tab shows each git folder of a space as its agents left it, and a note follows a turn that
// changed files. Agents already use git and gh through their shell, so this adds no tools and no buttons that change
// the repo. Its one change there is its cleanup: a checkout whose branch is merged goes (cleanup.ts). Every git and
// gh call goes through the Machine (host.run). The user can pop the tab out into a large view (REVIEW) and write
// comments on lines of a diff, which go to the space's agent in one message (review.ts).

export const PANEL = 'changes'
export const REVIEW = 'changes-review'
const GIT_TIMEOUT_MS = 30_000
const GH_TIMEOUT_MS = 15_000
// gh asks GitHub, so a PR's status is kept this long between draws, unless the user refreshes or a turn ends.
export const PR_TTL_MS = 60_000
const DIFF_MAX_LINES = 800
// A group lists at most this many files; a build folder an agent forgot to ignore can hold thousands.
export const FILES_MAX = 200
// While a space's agents work, its tabs are drawn again at most this often after their shell commands, edits and turn
// ends; and a repo's state, once read, is shared by every tab showing it for this long.
export const LIVE_REFRESH_MS = 3000

type Run = ExtensionHost['run']

// from: a rename's old path. staged: how much of an uncommitted change is in git's index.
export type FileChange = {
  path: string
  from?: string
  added?: number
  removed?: number
  binary?: boolean
  untracked?: boolean
  staged?: 'all' | 'part'
  // The kind of file nobody reads line by line ("lock file"), so its diff starts folded.
  generated?: string
  // Only whitespace changed, and whitespace changes are hidden.
  whitespace?: boolean
  // Marked viewed, and unchanged since.
  viewed?: boolean
}

export type PrStatus = {
  number: number
  title: string
  state: string
  url: string
  checks?: 'passing' | 'failing' | 'running'
}

// One git folder of a space: its checkout in the work folder, or the folder itself before the first message.
// label: the card's title, when the folder's name isn't enough (a worker's own checkout).
type Target = { folder: string; path: string; checkout?: Checkout; label?: string }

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

const counted = (path: string, added: string, removed: string): FileChange =>
  added === '-' ? { path, binary: true } : { path, added: Number(added), removed: Number(removed) }

// git diff --numstat, plain or with -z, where a rename is "added\tremoved\t\0old\0new\0".
export function parseNumstat(out: string): FileChange[] {
  if (!out.includes('\0')) {
    return out
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [added = '', removed = '', ...rest] = line.split('\t')
        return counted(rest.join('\t'), added, removed)
      })
  }
  const parts = out.split('\0')
  const files: FileChange[] = []
  for (let i = 0; i < parts.length; i++) {
    const head = parts[i]!.match(/^\n?([-\d]+)\t([-\d]+)\t([\s\S]*)$/)
    if (!head) continue
    const [, added = '', removed = '', path = ''] = head
    if (path) files.push(counted(path, added, removed))
    else {
      const from = parts[++i] ?? ''
      const to = parts[++i] ?? ''
      files.push({ ...counted(to, added, removed), from })
    }
  }
  return files
}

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
  const workers = (space.workerCheckouts ?? [])
    .filter((c) => isRepo(c.path))
    .map(({ worker, name, state, ...checkout }) => ({
      folder: checkout.folder,
      path: checkout.path,
      checkout,
      label: `${basename(checkout.folder)} · worker ${name}${state === 'working' ? '' : state === 'kept' ? ' (kept)' : ' (to review)'}`,
      worker,
    }))
  const own = workers.filter((w) => w.worker === chatId)
  if (own.length) return own.map(({ worker: _, ...target }) => target)
  // A folder of the user's that went missing still shows, to say so.
  const waiting = space.folders
    .filter((f) => f.git && (!existsSync(f.path) || isRepo(f.path)) && !checkouts.some((c) => c.folder === f.path))
    .map((f) => ({ folder: f.path, path: f.path }))
  return [...checkouts, ...waiting, ...workers.map(({ worker: _, ...target }) => target)]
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
    if (state.branch === 'HEAD' && hasHead) state.detached = hasHead.slice(0, 7)
    state.upstream = upstream
    if (state.upstream) {
      const counts = await tryGit(run, path, ['rev-list', '--left-right', '--count', '@{upstream}...HEAD'])
      const [behind, ahead] = (counts ?? '').split(/\s+/).map(Number)
      if (Number.isFinite(ahead) && Number.isFinite(behind)) Object.assign(state, { ahead, behind })
    }
    const from = target.checkout?.from
    const base = from && from !== state.branch ? from : defaultBase
    const forkPoint =
      hasHead && base && base !== state.branch ? await tryGit(run, path, ['merge-base', base, 'HEAD']) : undefined
    const hide = options.whitespace === true
    const [committed, tracked, staged, unstaged, untracked, prStatus, committedW, trackedW] = await Promise.all([
      base && forkPoint ? git(run, path, [...NUMSTAT, forkPoint, 'HEAD']) : undefined,
      hasHead ? git(run, path, [...NUMSTAT, 'HEAD']) : '',
      hasHead ? git(run, path, ['diff', '--cached', '--name-only', '-z', '--find-renames', 'HEAD']) : '',
      hasHead ? git(run, path, ['diff', '--name-only', '-z']) : '',
      git(run, path, ['ls-files', '--others', '--exclude-standard']),
      pr && state.branch && state.branch !== 'HEAD' ? pr(state.branch) : undefined,
      hide && base && forkPoint ? git(run, path, [...NUMSTAT, '-w', forkPoint, 'HEAD']) : undefined,
      hide && hasHead ? git(run, path, [...NUMSTAT, '-w', 'HEAD']) : undefined,
    ])
    if (base && committed !== undefined) {
      state.base = base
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
type Selected = { path: string; group: Group; file: string }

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
  const forkPoint = (await git(run, path, ['merge-base', state.base!, 'HEAD'])).trim()
  return git(run, path, ['diff', ...flags, '--find-renames', forkPoint, 'HEAD', '--', ...paths])
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`

const countsOf = (file: FileChange) =>
  file.binary ? 'binary' : file.untracked ? 'new' : file.whitespace ? 'whitespace only' : `+${file.added} −${file.removed}`

const GENERATED_HINT = 'Its diff starts folded: lock and generated files are rarely worth reading line by line'
const VIEWED_HINT = 'You marked it viewed. The mark clears if the file changes again'

function fileItem(state: RepoState, group: Group, file: FileChange, selected?: Selected, comments = 0, popup = false, problems: Pick<Problem, 'severity'>[] = []): ExtensionListItem {
  const counts = countsOf(file)
  const value = { path: state.target.path, group, file: file.path }
  const marks: NonNullable<ExtensionListItem['badges']> = []
  if (problems.length) marks.push({ text: countText(problems), tone: toneOf(problems), hint: 'Problems the checks found in this file' })
  if (file.generated) marks.push({ text: file.generated, tone: 'muted', hint: GENERATED_HINT })
  if (file.staged === 'all') marks.push({ text: 'staged', tone: 'muted', hint: 'Staged for the next commit' })
  if (file.staged === 'part') marks.push({ text: 'partly staged', tone: 'muted', hint: 'Some of its changes are staged for the next commit' })
  if (comments > 0) marks.push({ text: `${comments}`, tone: 'accent', hint: plural(comments, 'comment') })
  const badges = marks.length ? { badges: marks } : {}
  const label = file.from ? `${file.from} → ${file.path}` : file.path
  const button = viewedButton(file, value)
  // The tab is a menu: a file's row opens its diff in the pop-out, never under the row.
  if (popup) {
    return { key: `${group}:${file.path}`, label, path: true, detail: counts, ...badges, action: { name: 'review', value }, popup: REVIEW, hint: 'Open the diff', button }
  }
  const open = selected?.path === state.target.path && selected.group === group && selected.file === file.path
  return {
    key: `${group}:${file.path}`,
    label,
    path: true,
    detail: counts,
    selected: open,
    ...badges,
    action: { name: 'open', value },
    hint: 'Show the diff',
    button,
  }
}

// A row's Viewed toggle, after GitHub's per-file checkbox; its label is its state, so the row needs no viewed badge.
function viewedButton(file: FileChange, value: Selected): NonNullable<ExtensionListItem['button']> {
  return file.viewed
    ? { label: '✓ Viewed', action: { name: 'viewed', value }, hint: `${file.path} is viewed. Click to mark it not viewed` }
    : { label: 'Mark viewed', action: { name: 'viewed', value }, hint: `Mark ${file.path} viewed (V in its diff). The mark clears if the file changes again` }
}

const PR_TONES: Record<string, ExtensionTone> = { OPEN: 'success', MERGED: 'accent', CLOSED: 'faint' }
const CHECK_TONES: Record<NonNullable<PrStatus['checks']>, ExtensionTone> = {
  passing: 'success',
  failing: 'error',
  running: 'warning',
}

// A diff, or why it couldn't be read.
export type Diff = string | { error: string }

// popup: file rows open their diffs in the pop-out rather than below them.
// checks: the repo's check results and run, for counts, the run's lines and problems in files the change didn't touch.
export type RepoViewOptions = { comments?: ReviewComment[]; diffKey?: string; popup?: boolean; checks?: RepoChecks }

export const diffKeyOf = (s: Selected) => `${s.path}\n${s.group}\n${s.file}`

// The diff of the file open in a panel, with its comments and the actions to add, edit and delete them. open: its
// lines open in the user's editor.
// annotations: the file's problems, drawn under their lines.
// goTo: the line a file link named, to scroll to.
export function diffView(
  selected: Selected,
  diff: string,
  comments: ReviewComment[],
  fill = false,
  open = false,
  annotations?: ExtensionDiffAnnotation[],
  goTo?: { key: string; line: number },
): ExtensionView {
  const mine = comments.filter((c) => c.path === selected.path && c.group === selected.group && c.file === selected.file)
  return {
    type: 'diff',
    key: diffKeyOf(selected),
    text: diff,
    comments: viewComments(diffRows(diff), mine),
    comment: 'comment',
    remove: 'uncomment',
    maxLines: DIFF_MAX_LINES,
    ...(fill && { fill }),
    ...(open && { open: 'edit' }),
    ...(annotations && {
      annotations,
      annotationButton: { label: 'Comment', action: 'problem-comment', hint: 'Add it to your review comments on this line, to send with the rest' },
      jump: 'jump',
    }),
    viewed: 'viewed',
    ...(goTo && { goTo }),
  }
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

// A repo's header: its branch, where it stands against its upstream, and its pull request and CI.
function badgesOf(state: RepoState, comments: number, problems: Pick<Problem, 'severity'>[] = []): NonNullable<ExtensionListItem['badges']> {
  const { target } = state
  const badges: NonNullable<ExtensionListItem['badges']> = []
  if (state.detached) {
    badges.push({ text: `detached at ${state.detached}`, tone: 'warning', hint: 'No branch is checked out' })
  } else if (state.branch) {
    const hint = target.checkout ? undefined : 'Not checked out yet: this is the folder itself'
    badges.push({ text: state.branch, tone: 'normal', ...(hint && { hint }) })
  }
  const { upstream, ahead, behind } = state
  if (upstream) {
    if (ahead) badges.push({ text: `↑${ahead}`, hint: `${plural(ahead, 'commit')} not pushed to ${upstream}` })
    if (behind) {
      badges.push({ text: `↓${behind}`, tone: 'warning', hint: `${plural(behind, 'commit')} on ${upstream} not here` })
    }
  } else if (state.remote && state.branch && state.branch !== 'HEAD' && state.committed.length) {
    badges.push({ text: 'Not pushed', tone: 'faint', hint: 'The branch has commits and no upstream' })
  }
  if (state.pr) {
    badges.push({ text: state.pr.state.toLowerCase(), tone: PR_TONES[state.pr.state] ?? 'muted' })
    if (state.pr.checks) badges.push({ text: `CI ${state.pr.checks}`, tone: CHECK_TONES[state.pr.checks] })
  }
  if (comments) badges.push({ text: plural(comments, 'comment'), tone: 'accent', hint: 'Not sent yet' })
  if (problems.length) badges.push({ text: countText(problems), tone: toneOf(problems), hint: 'Problems the checks found in this repo' })
  const files = [...state.uncommitted.slice(0, FILES_MAX), ...state.committed.slice(0, FILES_MAX)]
  const viewed = files.filter((f) => f.viewed).length
  if (viewed) badges.push({ text: `${viewed} of ${files.length} viewed`, tone: viewed === files.length ? 'success' : 'muted', hint: VIEWED_HINT })
  return badges
}

export function repoView(state: RepoState, selected?: Selected, diff?: Diff, options: RepoViewOptions = {}): ExtensionView {
  const { target } = state
  const title = target.label ?? basename(target.folder)
  const hint = target.label ? `${title}\n${target.path}` : target.path
  if (state.error) {
    return { type: 'section', title, hint, children: [{ type: 'text', text: state.error, tone: 'error', small: true }] }
  }
  const comments = (options.comments ?? []).filter((c) => c.path === target.path)
  const children: ExtensionView[] = []
  if (state.pr) children.push({ type: 'link', text: `#${state.pr.number} ${state.pr.title}`, url: state.pr.url })
  const checks = options.checks ?? {}
  const changed = new Set([...state.uncommitted, ...state.committed].map((f) => f.path))
  const { byFile, elsewhere } = splitProblems(checks.progress ? undefined : checks.results, changed)
  const inChanged = [...byFile.values()].reduce((n, list) => n + list.length, 0)
  children.push(...checksView(target.path, checks, inChanged))
  const group = (name: Group, heading: string, files: FileChange[]) => {
    if (!files.length) return
    children.push({ type: 'text', text: heading, tone: 'muted', small: true })
    const shown = files.slice(0, FILES_MAX)
    const count = (file: string) => comments.filter((c) => c.group === name && c.file === file).length
    const problemsIn = (file: string) => (byFile.get(file) ?? []).map((p) => p.problem)
    children.push({ type: 'list', label: heading, items: shown.map((f) => fileItem(state, name, f, selected, count(f.path), options.popup, problemsIn(f.path))) })
    if (files.length > shown.length) {
      children.push({ type: 'text', text: `and ${plural(files.length - shown.length, 'more file')}`, tone: 'muted', small: true })
    }
    const open = !options.popup && selected?.path === target.path && selected.group === name
    if (!open || diff === undefined || !shown.some((f) => f.path === selected.file)) return
    if (typeof diff !== 'string') {
      children.push({ type: 'text', text: diff.error, tone: 'error', small: true })
      return
    }
    children.push(diff.trim() ? diffView(selected, diff, comments) : { type: 'empty', text: 'No diff' })
  }
  group('uncommitted', 'Uncommitted', state.uncommitted)
  group('committed', `Committed since ${state.base}`, state.committed)
  if (!state.uncommitted.length && !state.committed.length) children.push(noChanges(state))
  children.push(...elsewhereView(target.path, elsewhere, checks.stale))
  const all = checks.progress ? [] : (checks.results?.problems ?? [])
  return { type: 'section', title, hint, badges: badgesOf(state, comments.length, all), children }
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
  // Per chat and panel (the tab and its pop-out each have their own, keyed by keyOf): the file open, what the panel last
  // showed, so opening a file's diff draws from it instead of reading every repo again, and the diff it showed, which a
  // comment's line indexes refer to.
  const selected = new Map<string, Selected>()
  const shownDiffs = new Map<string, { selected: Selected; text: string }>()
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
  // Per panel, the lock and generated files the user unfolded, by diffKeyOf.
  const unfolded = new Map<string, Set<string>>()
  // Per space, its checks running: each repo's tools' progress, and how to stop them all.
  const checkRuns = new Map<string, { stop: () => void; progress: Map<string, RepoChecks['progress']>; names: Map<string, string[]> }>()
  // Comments deleted lately, by id, with where they stood, so Undo can put one back.
  const removed = new Map<string, { comment: ReviewComment; index: number }>()
  // Per chat, the file a link in it opened in the pop-out, until the user picks another there.
  const linked = new Map<string, LinkedFile>()
  let links = 0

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

  const checksButton = (running: boolean): ExtensionView =>
    running
      ? { type: 'button', label: 'Stop checks', variant: 'ghost', action: { name: 'stop-checks' }, hint: 'Keeps what they found so far' }
      : {
          type: 'button',
          label: 'Run checks',
          variant: 'ghost',
          action: { name: 'checks' },
          hint: 'The repo’s own linters and type checkers',
        }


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
    }
  }
  const forgetRare = (path: string) => {
    for (const key of rare.keys()) if (key.startsWith(rareKeyOf(path, ''))) rare.delete(key)
  }
  const readKeyOf = (target: Target, whitespace: boolean) => `${target.path}\n${target.checkout?.from ?? ''}\n${whitespace}`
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

  const readDiff = (host: ExtensionHost, state: RepoState, pick: Selected, whitespace = false): Promise<Diff> =>
    diffOf(host.run, state, pick.group, pick.file, whitespace).catch((e) => ({
      error: `Couldn’t read the diff: ${errorText(String(e?.message ?? e), state.target.path)}`,
    }))

  // What a panel shows: every repo's state (kept from its last draw after a click that only opens a file), the file open
  // and its diff.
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
    let pick = selected.get(key)
    const picked = pick && states.find((s) => s.target.path === pick!.path)
    // A file that left its group (committed, reverted, its checkout gone) closes.
    if (pick && !picked?.[pick.group].some((f) => f.path === pick!.file)) {
      selected.delete(key)
      pick = undefined
    }
    const diff = picked && pick && !folded(key, picked, pick) ? await readDiff(host, picked, pick, whitespace) : undefined
    if (pick && typeof diff === 'string') shownDiffs.set(key, { selected: pick, text: diff })
    else shownDiffs.delete(key)
    return { states, pick, picked: pick ? picked : undefined, diff, whitespace }
  }

  // A lock or generated file stays folded in a panel until the user opens it there.
  const folded = (key: string, state: RepoState, pick: Selected) =>
    !!state[pick.group].find((f) => f.path === pick.file)?.generated && !unfolded.get(key)?.has(diffKeyOf(pick))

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

  // The file as it is on disk, if it's still there: what Open in editor opens.
  const onDisk = (pick: Selected) => {
    const path = join(pick.path, pick.file)
    return existsSync(path) ? path : undefined
  }

  // The open file's name, with its Viewed tick and Open in editor.
  // problems: how many the checks found in the file, offered as comments.
  const fileHeader = (pick: Selected, state: RepoState, change: FileChange, problems = 0): ExtensionView => ({
    type: 'row',
    justify: 'between',
    children: [
      {
        type: 'text',
        text: change.from ? `${change.from} → ${pick.file}` : pick.file,
        mono: true,
        hint: `${state.target.label ?? basename(state.target.folder)} · ${pick.group}`,
      },
      {
        type: 'row',
        justify: 'end',
        children: [
          ...(problems
            ? [
                {
                  type: 'button',
                  label: problems === 1 ? 'Comment on the problem' : `Comment on all ${problems}`,
                  variant: 'ghost',
                  action: { name: 'problems-comment', value: { path: pick.path, file: pick.file } },
                  hint: 'Make this file’s problems review comments on their lines. Send then sends them with the rest.',
                } satisfies ExtensionView,
              ]
            : []),
          {
            type: 'button',
            label: change.viewed ? '✓ Viewed' : 'Mark as viewed',
            variant: change.viewed ? 'normal' : 'ghost',
            action: { name: 'viewed', value: { ...pick } },
            hint: change.viewed ? 'Viewed. Click or press V to mark it not viewed' : 'Tick it off (V). The mark clears if the file changes again',
          },
          ...(onDisk(pick)
            ? [
                {
                  type: 'button',
                  label: 'Open in editor',
                  variant: 'ghost',
                  action: { name: 'edit', value: { ...pick } },
                  hint: 'Open the file in your editor. To open it at a line, click the line’s number, or press O on it',
                } satisfies ExtensionView,
              ]
            : []),
        ],
      },
    ],
  })

  const pickOf = (value: unknown): Selected | undefined => {
    const { path, group, file } = (value ?? {}) as { path?: unknown; group?: unknown; file?: unknown }
    if (typeof path !== 'string' || typeof file !== 'string' || (group !== 'uncommitted' && group !== 'committed')) return undefined
    return { path, group, file }
  }

  const panelAction = async (action: ExtensionAction, chat: ChatDetail, { host, values }: ExtensionContext, panel: string) => {
    const key = keyOf(chat.id, panel)
    if (['open', 'review', 'popout', 'jump'].includes(action.name)) linked.delete(chat.id)
    if (action.name === 'checks') {
      const only = (action.value as { path?: unknown } | null)?.path
      startChecks(host, chat.id, values, typeof only === 'string' ? only : undefined)
      return
    }
    if (action.name === 'stop-checks') {
      const spaceId = spaceIdOf(host, chat.id)
      if (spaceId) checkRuns.get(spaceId)?.stop()
      return
    }
    if (action.name === 'open-problem') {
      const { path, file, line } = (action.value ?? {}) as { path?: unknown; file?: unknown; line?: unknown }
      if (typeof path !== 'string' || typeof file !== 'string') return
      await host.openInEditor(chat.id, join(path, file), typeof line === 'number' && line > 0 ? line : undefined)
      return
    }
    if (action.name === 'problems-comment') {
      const { path, file } = (action.value ?? {}) as { path?: unknown; file?: unknown }
      if (typeof path !== 'string') return
      await commentProblems(host, chat.id, key, path, (p) => file === undefined || p.file === file)
      return
    }
    if (action.name === 'problem-comment') {
      const pick = selected.get(key)
      const index = Number(action.value)
      if (!pick || !Number.isInteger(index)) return
      await commentProblems(host, chat.id, key, pick.path, (_, i) => i === index)
      return
    }
    if (action.name === 'jump') {
      const by = (action.value as { by?: unknown } | null)?.by === -1 ? -1 : 1
      const storage = storageOf(host, chat.id)
      const states = shownStates.get(key) ?? []
      if (!storage) return
      const { checks } = await checksNow(host, chat.id, states)
      const files = states.flatMap((s) => {
        const c = checks.get(s.target.path)
        if (!c?.results || c.stale) return []
        const with_ = new Set(c.results.problems.map((p) => p.file))
        return (['uncommitted', 'committed'] as const).flatMap((group) => s[group].filter((f) => with_.has(f.path)).map((f) => ({ path: s.target.path, group, file: f.path })))
      })
      const open = selected.get(key)
      const at = files.findIndex((f) => open && f.path === open.path && f.group === open.group && f.file === open.file)
      const next = files[at < 0 ? (by === 1 ? 0 : files.length - 1) : at + by]
      if (!next) return
      selected.set(key, next)
      reuse.add(key)
      host.refresh(chat.id)
      return
    }
    if (action.name === 'unfold') {
      const pick = pickOf(action.value)
      if (!pick) return
      unfolded.set(key, (unfolded.get(key) ?? new Set()).add(diffKeyOf(pick)))
      reuse.add(key)
      host.refresh(chat.id)
      return
    }
    if (action.name === 'edit') {
      const pick = pickOf(action.value) ?? selected.get(key)
      if (!pick) return
      const line = Number((action.value as { line?: unknown } | null)?.line)
      await host.openInEditor(chat.id, join(pick.path, pick.file), Number.isInteger(line) && line > 0 ? line : undefined)
      return
    }
    if (action.name === 'viewed') {
      const pick = pickOf(action.value) ?? selected.get(key)
      const storage = storageOf(host, chat.id)
      if (!pick || !storage) return
      const viewed = loadViewed(storage)
      const id = viewKey(pick.path, pick.group, pick.file)
      if (viewed[id] !== undefined) delete viewed[id]
      else viewed[id] = (await fingerprints(host.run, pick.path, pick.group, [pick.file])).get(pick.file) ?? 'gone'
      saveViewed(storage, viewed)
      redrawSpace(host, chat.id)
      return
    }
    if (action.name === 'refresh') {
      forget(host, chat.id)
      if (cleansUp(values)) await sweep(host, chat)
      // The other panel reads git again too, next time it draws.
      host.refresh(chat.id)
      return
    }
    if (action.name === 'popout') {
      // The tab's Pop out: the pop-out opens on the file open in the tab, else on the first of the repo it was for.
      const path = (action.value as { path?: unknown } | null)?.path
      const tab = selected.get(keyOf(chat.id, PANEL))
      const into = keyOf(chat.id, REVIEW)
      if (tab && (path === undefined || tab.path === path)) selected.set(into, tab)
      else if (typeof path === 'string') {
        const state = shownStates.get(key)?.find((s) => s.target.path === path)
        const group = state?.uncommitted.length ? 'uncommitted' : 'committed'
        const file = state?.[group][0]
        if (file) selected.set(into, { path, group, file: file.path })
        else selected.delete(into)
      }
      reuse.add(key)
      host.refresh(chat.id)
      return
    }
    if (action.name === 'review') {
      // A file's row in the tab: the pop-out opens on that file.
      const value = action.value as { path?: unknown; group?: unknown; file?: unknown } | null
      const { path, group, file } = value ?? {}
      if (typeof path !== 'string' || typeof file !== 'string' || (group !== 'uncommitted' && group !== 'committed')) return
      selected.set(keyOf(chat.id, REVIEW), { path, group, file })
      reuse.add(key)
      host.refresh(chat.id)
      return
    }
    if (action.name === 'open') {
      const value = action.value as { path?: unknown; group?: unknown; file?: unknown } | null
      const { path, group, file } = value ?? {}
      const known = group === 'uncommitted' || group === 'committed'
      if (typeof path !== 'string' || typeof file !== 'string' || !known) return
      const open = selected.get(key)
      const same = open?.path === path && open.group === group && open.file === file
      // In the pop-out a file stays open; the tab's second click folds its diff away.
      if (same && panel === PANEL) selected.delete(key)
      else selected.set(key, { path, group, file })
      reuse.add(key)
      return
    }
    const storage = storageOf(host, chat.id)
    if (!storage) return
    if (action.name === 'comment') {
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
        if (!shown) throw new Error('That diff isn’t open any more')
        const at = anchorOf(diffRows(shown.text), Number(value?.start), Number(value?.end))
        if (!at) throw new Error('Those lines can’t take a comment')
        const id = `c${host.now().getTime().toString(36)}${Math.random().toString(36).slice(2, 6)}`
        comments.push({ id, ...shown.selected, ...at, text, at: host.now().toISOString() })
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
    description:
      'A Changes tab for spaces with git folders: each checkout’s branch, how far it is from its upstream, the files ' +
      'changed with their diffs, and its pull request if gh is signed in. Read-only.',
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
          'is merged and deleted on the remote.',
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
        description: 'After a turn that changed files, Changes runs the checks by itself, as its Run checks button does.',
        type: 'boolean',
        default: false,
      },
    ],
    spaceSettings: [
      {
        key: 'hideWhitespace',
        label: 'Hide whitespace changes',
        description: 'Changes leave out lines whose only change is whitespace, as git diff -w does.',
        type: 'boolean',
        default: false,
      },
    ],
    panels: [
      {
        id: PANEL,
        title: 'Changes',
        icon: 'diff',
        shown: (chat, { host }) => chat.keepsContext && targetsOf(host, chat.id).length > 0,
        async render(chat, { host }) {
          const { states } = await panelState(host, chat, PANEL)
          const comments = commentsFor(host, chat.id, states)
          const found = checksFor(host, chat.id, states)
          if (found.stale) await found.stale()
          const { checks, running } = found
          const changed = states.some((s) => s.uncommitted.length || s.committed.length)
          const top: ExtensionView[] = [
            ...sendButton(comments.length),
            ...(changed
              ? [
                  {
                    type: 'button',
                    label: 'Pop out',
                    variant: 'ghost',
                    action: { name: 'popout' },
                    popup: REVIEW,
                    hint: 'Open the changes in a large view, to read the diffs and comment on them',
                  } satisfies ExtensionView,
                ]
              : []),
            checksButton(running),
            {
              type: 'button',
              label: 'Refresh',
              variant: 'ghost',
              action: { name: 'refresh' },
              hint: 'Look at git and the pull requests again',
            },
          ]
          return {
            type: 'stack',
            gap: 'normal',
            children: [
              { type: 'row', justify: 'end', children: top },
              // One line a file; a diff opens in the pop-out.
              ...states.map((s) => repoView(s, undefined, undefined, { comments, popup: true, checks: checks.get(s.target.path) })),
            ],
          }
        },
        async onAction(action, chat, context) {
          await panelAction(action, chat, context, PANEL)
        },
      },
      {
        id: REVIEW,
        title: 'Changes',
        icon: 'diff',
        placement: 'popup',
        shown: (chat, { host }) => chat.keepsContext && targetsOf(host, chat.id).length > 0,
        async render(chat, { host }) {
          let { states, pick, picked, diff, whitespace } = await panelState(host, chat, REVIEW)
          const key = keyOf(chat.id, REVIEW)
          // The pop-out always shows a file when there is one: the first worth reading, else the first of any. Not when a
          // link opened a file with no changes, which shows instead.
          if (!pick && !linked.has(chat.id)) {
            const files = states.flatMap((s) =>
              (['uncommitted', 'committed'] as const).flatMap((group) =>
                s[group].map((f) => ({ state: s, change: f, pick: { path: s.target.path, group, file: f.path } })),
              ),
            )
            const first = files.find((f) => !f.change.generated) ?? files[0]
            if (first) {
              pick = first.pick
              picked = first.state
              selected.set(key, pick)
              diff = folded(key, picked, pick) ? undefined : await readDiff(host, picked, pick, whitespace)
              if (typeof diff === 'string') shownDiffs.set(key, { selected: pick, text: diff })
            }
          }
          const link = linked.get(chat.id)
          const linkedHere = link && pick && link.path === pick.path && link.file === pick.file
          const unchanged = link && !linkedHere && states.some((s) => s.target.path === link.path) ? link : undefined
          const comments = commentsFor(host, chat.id, states)
          const found = checksFor(host, chat.id, states)
          if (found.stale) await found.stale()
          const { checks, running } = found
          const side: ExtensionView = {
            type: 'stack',
            gap: 'normal',
            children: [
              {
                type: 'row',
                children: [
                  ...sendButton(comments.length),
                  checksButton(running),
                  { type: 'button', label: 'Refresh', variant: 'ghost', action: { name: 'refresh' }, hint: 'Look at git and the pull requests again' },
                ],
              },
              {
                type: 'switch',
                setting: 'hideWhitespace',
                hint: 'Leave out lines whose only change is spaces, tabs or line breaks (git diff -w). Kept for this space.',
              },
              ...states.map((s) => repoView(s, unchanged ? undefined : pick, undefined, { comments, checks: checks.get(s.target.path) })),
            ],
          }
          if (unchanged) {
            const state = states.find((s) => s.target.path === unchanged.path)!
            return { type: 'split', side, main: unchangedFileView(unchanged, state.target.label ?? basename(state.target.folder)) }
          }
          const change = pick && picked ? picked[pick.group].find((f) => f.path === pick.file) : undefined
          const fileChecks = pick ? checks.get(pick.path) : undefined
          const fileProblems =
            pick && fileChecks?.results && !fileChecks.progress
              ? fileChecks.results.problems.map((problem, index) => ({ problem, index })).filter((p) => p.problem.file === pick!.file)
              : []
          const annotations = fileChecks?.results && !fileChecks.progress && !fileChecks.stale ? annotationsOf(fileProblems) : undefined
          const main: ExtensionView =
            pick && picked && change
              ? {
                  type: 'stack',
                  gap: 'tight',
                  children: [
                    fileHeader(pick, picked, change, fileChecks?.stale ? 0 : fileProblems.length),
                    folded(key, picked, pick)
                      ? {
                          type: 'empty',
                          title: `Folded: ${change.generated}`,
                          text: `${countsOf(change)} lines. Lock and generated files are rarely worth reading line by line.`,
                          action: { type: 'button', label: 'Show diff', action: { name: 'unfold', value: { ...pick } } },
                        }
                      : typeof diff === 'object'
                        ? { type: 'text', text: diff.error, tone: 'error', small: true }
                        : diff?.trim()
                          ? diffView(pick, diff, comments, true, !!onDisk(pick), annotations, linkedHere && link.line ? { key: link.key, line: link.line } : undefined)
                          : change.whitespace
                            ? { type: 'empty', text: 'Only whitespace changed in this file, and whitespace changes are hidden.' }
                            : { type: 'empty', text: 'No diff' },
                    ...(fileChecks?.stale ? fileProblemsView(fileProblems, pick.path) : []),
                  ],
                }
              : states[0]
                ? noChanges(states[0])
                : { type: 'empty', text: 'No changes' }
          return { type: 'split', side, main }
        },
        async onAction(action, chat, context) {
          await panelAction(action, chat, context, REVIEW)
        },
      },
    ],
    fileOpener: {
      label: 'Open in Changes',
      panel: REVIEW,
      shown: (chat, { host }) => chat.keepsContext && targetsOf(host, chat.id).length > 0,
      // A file in one of the chat's repos opens there: its diff if it changed, else the file as it is. Anything else, a
      // folder included, goes to the editor.
      async open(file, chat, { host }) {
        const targets = targetsOf(host, chat.id)
        const at = repoFileOf(file.path, targets.map((t) => t.path))
        const target = at && targets.find((t) => t.path === at.path)
        if (!at || !target || !isRepo(target.path) || statSync(file.path).isDirectory()) return false
        const state = await repoState(host.run, target, prFor(host.run, target.path), { whitespace: hidesWhitespace(host, chat.id), rare })
        const group = (['uncommitted', 'committed'] as const).find((g) => state[g].some((f) => f.path === at.file))
        const key = keyOf(chat.id, REVIEW)
        if (group) selected.set(key, { path: at.path, group, file: at.file })
        else selected.delete(key)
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
        unfolded.delete(key)
        selected.delete(key)
        shownStates.delete(key)
        shownDiffs.delete(key)
        reuse.delete(key)
      }
      linked.delete(chat.id)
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
