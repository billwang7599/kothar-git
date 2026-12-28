// The Git tab: one plain list of things to look at, each row named by what it is, never by a branch name or a count of
// a stack. Three parts: changes being made now (worktrees with changes), the open pull requests (one row each, with its
// number; the heading counts pull requests), and branches with no pull request (folded, counted apart). Each row opens
// the one review (viewer-review.ts). Nothing here changes the repo: pushing, committing and the rest are asked of the
// agent in chat. Pure: index.ts reads git and hands the parts in.
import { basename } from 'node:path'
import type { ExtensionListItem, ExtensionView } from '@kothar/extension-api'
import type { BranchPr } from './gh-extras.ts'
import type { RepoState, Target } from './repo-state.ts'
import { lineLabel, type ReviewComment } from './review.ts'
import type { Branch, RepoStacks } from './stacks.ts'
import type { Waiting } from './waiting.ts'

export const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : /(s|sh|ch|x)$/.test(one) ? 'es' : 's'}`

// The Git tab (PANEL) and the review it opens (REVIEW); a panel of a chat, as the caches key it.
export const PANEL = 'changes'
export const REVIEW = 'changes-review'
export const keyOf = (chatId: string, panel: string) => `${chatId}\n${panel}`

// What a row opens: a worktree as it is now, or a branch (a pull request's, or one with none) by its own changes.
export type ItemRef = { kind: 'worktree'; path: string } | { kind: 'branch'; repo: string; branch: string }
export const OPEN_ACTION = 'open'
export function refOf(value: unknown): ItemRef | undefined {
  const v = (value ?? {}) as { kind?: unknown; path?: unknown; repo?: unknown; branch?: unknown }
  if (v.kind === 'worktree' && typeof v.path === 'string') return { kind: 'worktree', path: v.path }
  if (v.kind === 'branch' && typeof v.repo === 'string' && typeof v.branch === 'string') return { kind: 'branch', repo: v.repo, branch: v.branch }
  return undefined
}
export const sameRef = (a: ItemRef | undefined, b: ItemRef | undefined) =>
  !!a && !!b && (a.kind === 'worktree' ? b.kind === 'worktree' && a.path === b.path : b.kind === 'branch' && a.repo === b.repo && a.branch === b.branch)

// The comments an item has waiting: a worktree's are on its path with no branch, a branch's name it.
export const commentsOn = <C extends ReviewComment>(comments: C[], ref: ItemRef) =>
  comments.filter((c) => (ref.kind === 'worktree' ? c.path === ref.path && c.branch === undefined : c.path === ref.repo && c.branch === ref.branch))

// A waiting comment as a row of its own, with Delete.
export const DELETE_LISTED = 'delete-comment'
export const commentRow = (c: ReviewComment, description: string): ExtensionListItem => ({
  key: c.id,
  label: c.text,
  wrap: true,
  description,
  button: { label: 'Delete', hint: 'Delete this comment', action: { name: DELETE_LISTED, value: c.id } },
})

// "5 min ago", "3 h ago", "yesterday", "4 days ago", from a time in ms. Its spaces don't break, so a narrow sidebar never
// leaves "1" at the end of one line and "min ago" on the next.
export function ago(at: number, now: number): string {
  const min = Math.floor((now - at) / 60_000)
  if (min < 1) return 'just now'
  if (min < 60) return `${min}\u00a0min\u00a0ago`
  const hours = Math.floor(min / 60)
  if (hours < 24) return `${hours}\u00a0h\u00a0ago`
  const days = Math.floor(hours / 24)
  return days === 1 ? 'yesterday' : days < 60 ? `${days}\u00a0days\u00a0ago` : `${Math.floor(days / 30)}\u00a0months\u00a0ago`
}

// Whether the chat works right in the user's folder, with no worktree of its own (yet).
export const inPlace = (target: Target) => !target.stands && (!target.checkout || target.path === target.folder)

// A worktree's name: a subagent's by its task, the space's own as such, and the user's folder as theirs.
export function worktreeTitle(target: Target, several: boolean) {
  if (target.label) return target.label
  if (inPlace(target)) return several ? `Your folder “${basename(target.folder)}”` : 'Your folder'
  return several ? `This space’s worktree of ${basename(target.folder)}` : 'This space’s worktree'
}

// Who a worktree belongs to and where its work stands, in words.
const STANDS: Record<NonNullable<Target['stands']>, string> = {
  working: 'Subagent still working',
  review: 'Subagent done, waiting for you',
  kept: 'Subagent done, kept for later',
}

// How much a worktree changed, as one phrase: "3 files · +40 −2", and what of it isn't committed. New files too large or
// too many to count (new-lines.ts) are named, so the lines never read as fewer than they are without a word.
export function worktreeSize(state: RepoState): string {
  const all = [...state.uncommitted, ...state.committed]
  const files = new Set(all.map((f) => f.path)).size
  const added = all.reduce((n, f) => n + (f.added ?? 0), 0)
  const removed = all.reduce((n, f) => n + (f.removed ?? 0), 0)
  const loose = new Set(state.uncommitted.map((f) => f.path)).size
  const uncounted = all.filter((f) => f.untracked && f.added === undefined && !f.binary).length
  const words = [plural(files, 'file'), `+${added} −${removed}`, ...(uncounted ? [`lines of ${plural(uncounted, 'new file')} not counted`] : [])]
  if (loose && !state.committed.length) words.push('not committed')
  else if (loose) words.push('partly committed')
  return words.join(' · ')
}

export const changedCount = (state: RepoState) => new Set([...state.uncommitted, ...state.committed].map((f) => f.path)).size

// Rows shown before "Show more", per part; a search shows up to SEARCH_MAX matches instead.
export const PAGE = 15
export const SEARCH_MAX = 50
// A search box shows once the tab lists more rows than this.
export const SEARCH_OVER = 8

export type RepoPart = {
  path: string
  name: string
  stacks?: RepoStacks
  // Open pull requests by branch, as of the last Fetch; undefined when no Fetch read them.
  prs?: Map<string, BranchPr>
  // The last Fetch found it isn't on GitHub, so it has no pull requests.
  offGitHub?: true
  // Branches checked out in a worktree the tab lists above: their work is there already.
  inWorktrees: Set<string>
}

export type TabInput = {
  worktrees: RepoState[]
  // Subagent worktrees not read yet (a busy space reads them a few at a time).
  unread: number
  repos: RepoPart[]
  comments: Waiting[]
  now: number
  // When GitHub last listed the pull requests shown, and whether the last Fetch had a problem.
  listedAt?: number
  fetchFailed?: boolean
  query?: string
  // How many extra pages each part shows ("prs", "local").
  more: Record<string, number>
  // The user's folds by part key.
  folds: Record<string, boolean>
  // The last send: how many went, and when, until the next comment.
  sent?: { count: number; at: number }
}

// Where each word of a search sits in text: [start, end) ranges, or undefined when a word is missing.
export function matchesOf(words: string[], text: string): [number, number][] | undefined {
  const lower = text.toLowerCase()
  const marks: [number, number][] = []
  for (const w of words) {
    const at = lower.indexOf(w)
    if (at < 0) return undefined
    marks.push([at, at + w.length])
  }
  return marks.sort((a, b) => a[0] - b[0])
}
export const searchWords = (query: string | undefined) => (query ?? '').toLowerCase().split(/\s+/).filter(Boolean)

type Row = { item: ExtensionListItem; haystack: string }

// What a branch sits on, in words: a pull request's number when it has one, else its newest work's words.
function onWords(b: Branch, part: RepoPart): string {
  const parent = b.parent ? part.stacks?.byName.get(b.parent) : undefined
  if (!parent) return `Based on ${part.stacks?.baseName ?? 'main'}`
  const pr = part.prs?.get(parent.name)
  return pr ? `Stacked on #${pr.number}` : `Stacked on “${parent.subject || parent.name}”`
}

const commentBadge = (n: number): NonNullable<ExtensionListItem['badges']> => (n ? [{ text: `${plural(n, 'comment')} waiting`, tone: 'accent' }] : [])

function worktreeRows(input: TabInput, popup: string): Row[] {
  const several = new Set(input.worktrees.map((s) => s.target.folder)).size > 1
  return input.worktrees.map((s) => {
    const ref: ItemRef = { kind: 'worktree', path: s.target.path }
    const who = s.target.stands ? `${STANDS[s.target.stands]} · ` : ''
    const label = worktreeTitle(s.target, several)
    const badges: NonNullable<ExtensionListItem['badges']> = [
      ...(s.stopped ? [{ text: s.stopped.conflicts.length ? 'conflicts' : `${s.stopped.kind} stopped`, tone: 'warning' as const }] : []),
      ...commentBadge(commentsOn(input.comments, ref).length),
    ]
    return {
      haystack: `${label}\n${s.branch ?? ''}`,
      item: {
        key: `w:${s.target.path}`,
        label,
        wrap: true,
        description: s.error ? s.error : `${who}${worktreeSize(s)}`,
        ...(badges.length && { badges }),
        action: { name: OPEN_ACTION, value: ref },
        popup,
      },
    }
  })
}

function prRows(input: TabInput, popup: string): Row[] {
  const several = input.repos.length > 1
  const rows: { number: number; row: Row }[] = []
  for (const part of input.repos) {
    for (const [name, pr] of part.prs ?? []) {
      const b = part.stacks?.byName.get(name)
      const ref: ItemRef = { kind: 'branch', repo: part.path, branch: name }
      const words = [`#${pr.number}`, b ? onWords(b, part) : 'Not fetched to this computer yet', ...(b ? [ago(b.date * 1000, input.now)] : []), ...(several ? [part.name] : [])]
      const badges: NonNullable<ExtensionListItem['badges']> = [
        ...(pr.checks === 'failing' ? [{ text: 'checks failing', tone: 'error' as const }] : []),
        ...(b?.ahead && b.pushed ? [{ text: 'newer here than on GitHub', tone: 'warning' as const }] : []),
        ...commentBadge(commentsOn(input.comments, ref).length),
      ]
      const label = pr.title || b?.subject || name
      rows.push({
        number: pr.number,
        row: {
          haystack: `${label}\n#${pr.number}\n${name}`,
          item: { key: `p:${part.path}:${name}`, label, wrap: true, description: words.join(' · '), ...(badges.length && { badges }), action: { name: OPEN_ACTION, value: ref }, popup },
        },
      })
    }
  }
  // Newest first: pull requests are numbered as they're opened.
  return rows.sort((a, b) => b.number - a.number).map((r) => r.row)
}

// Branches of this computer with no open pull request: never the default branch, a backup, a finished subagent's, one
// already in the default branch, or one a worktree above has out.
function localRows(input: TabInput, popup: string): { rows: Row[]; local: number } {
  const several = input.repos.length > 1
  const found: { date: number; row: Row }[] = []
  let local = 0
  for (const part of input.repos) {
    const stacks = part.stacks
    if (!stacks) continue
    for (const b of stacks.byName.values()) {
      if (!b.local || b.merged || b.hidden || b.gone || part.prs?.has(b.name) || part.inWorktrees.has(b.name)) continue
      const ref: ItemRef = { kind: 'branch', repo: part.path, branch: b.name }
      const mine = !b.pushed || b.noRemote
      if (mine) local++
      const where = b.noRemote ? 'Only on this computer (no remote)' : mine ? 'Only on this computer' : 'On GitHub, no pull request'
      const words = [where, onWords(b, part), plural(b.adds, 'commit'), ago(b.date * 1000, input.now), ...(several ? [part.name] : [])]
      const label = b.subject || b.name
      const badges = commentBadge(commentsOn(input.comments, ref).length)
      found.push({
        date: b.date,
        row: { haystack: `${label}\n${b.name}`, item: { key: `b:${part.path}:${b.name}`, label, wrap: true, description: words.join(' · '), ...(badges.length && { badges }), action: { name: OPEN_ACTION, value: ref }, popup } },
      })
    }
  }
  return { rows: found.sort((a, b) => b.date - a.date).map((f) => f.row), local }
}

// A part's rows as the user asked for them: matching the search, or the first pages, with Show more under them.
function shownRows(rows: Row[], key: string, input: TabInput): ExtensionView[] {
  const words = searchWords(input.query)
  if (words.length) {
    const hits = rows.flatMap((r) => {
      const label = r.item.label
      if (!matchesOf(words, r.haystack)) return []
      const marks = matchesOf(words, label)
      return [{ ...r.item, ...(marks && { marks }) }]
    })
    if (!hits.length) return [{ type: 'text', text: `None match “${input.query!.trim()}”.`, tone: 'muted', small: true }]
    const cut = hits.slice(0, SEARCH_MAX)
    return [
      { type: 'list', label: key, items: cut },
      ...(hits.length > SEARCH_MAX ? [{ type: 'text' as const, text: `and ${hits.length - SEARCH_MAX} more. Type more words to narrow it.`, tone: 'muted' as const, small: true }] : []),
    ]
  }
  const limit = PAGE * (1 + (input.more[key] ?? 0))
  const left = rows.length - limit
  return [
    { type: 'list', label: key, items: rows.slice(0, limit).map((r) => r.item) },
    ...(left > 0
      ? [{ type: 'row' as const, justify: 'start' as const, children: [{ type: 'button' as const, label: `Show ${Math.min(PAGE, left)} more of ${left}`, variant: 'ghost' as const, action: { name: 'more', value: key } }] }]
      : []),
  ]
}

// Comments with no row in the tab to open them from (their worktree or branch is gone, or has nothing to list now): each
// on its own row, so every comment the Send button counts can be read and deleted. One whose changes can still be
// opened opens them.
function elsewhereRows(input: TabInput, listed: Row[], popup: string): ExtensionListItem[] {
  const refs = listed.map((r) => refOf(r.item.action?.value)).filter((r) => r !== undefined)
  return input.comments
    .filter((c) => !refs.some((ref) => commentsOn([c], ref).length))
    .map((c) => {
      const stacks = input.repos.find((r) => r.path === c.path)?.stacks
      const branchGone = c.branch !== undefined && !c.gone && !!stacks && !stacks.byName.has(c.branch)
      const ref: ItemRef = c.branch === undefined ? { kind: 'worktree', path: c.path } : { kind: 'branch', repo: c.path, branch: c.branch }
      return {
        ...commentRow(c, `${lineLabel(c)} · ${branchGone ? `Its branch, ${c.branch}, is gone` : c.where}`),
        ...(!c.gone && !branchGone && { action: { name: OPEN_ACTION, value: ref }, popup }),
      }
    })
}

const count = (n: number) => [{ text: String(n), tone: 'faint' as const }]

export function tabView(input: TabInput, popup: string): ExtensionView[] {
  const worktrees = worktreeRows(input, popup)
  const prs = prRows(input, popup)
  const { rows: local, local: onlyHere } = localRows(input, popup)
  const searching = searchWords(input.query).length > 0
  const total = worktrees.length + prs.length + local.length
  const fetched = input.repos.some((r) => r.prs !== undefined)
  const folded = (key: string, start: boolean) => (searching ? true : (input.folds[key] ?? start))
  const parts: ExtensionView[] = []
  if (total > SEARCH_OVER || searching)
    parts.push({ type: 'search', key: 'git-tab', value: input.query ?? '', placeholder: 'Search titles, #numbers, branches', label: 'Search the Git tab', action: 'search' })
  if (input.sent) parts.push({ type: 'notice', tone: 'info', text: `Sent ${plural(input.sent.count, 'comment')} to the agent ${ago(input.sent.at, input.now)}. Its reply is in the chat.` })

  const elsewhere = searching ? [] : elsewhereRows(input, [...worktrees, ...prs, ...local], popup)
  if (elsewhere.length)
    parts.push({
      type: 'section',
      title: 'Other comments waiting',
      key: 'comments',
      fold: 'fold',
      open: folded('comments', true),
      badges: count(elsewhere.length),
      children: [
        { type: 'text', text: 'Written on changes that aren’t in the lists below. Send gives them to the agent with the rest.', tone: 'muted', small: true },
        { type: 'list', label: 'Other comments waiting', items: elsewhere },
      ],
    })

  // Changes being made now.
  const unread: ExtensionView[] = input.unread
    ? [
        { type: 'text', text: `${plural(input.unread, 'more subagent worktree')} not checked yet.`, tone: 'muted', small: true },
        { type: 'row', justify: 'start', children: [{ type: 'button', label: `Check ${Math.min(24, input.unread)} more`, variant: 'ghost', action: { name: 'more-worktrees' } }] },
      ]
    : []
  parts.push({
    type: 'section',
    title: 'Changes being made now',
    key: 'now',
    fold: 'fold',
    open: folded('now', true),
    badges: count(worktrees.length),
    children: [
      ...(worktrees.length ? shownRows(worktrees, 'now', input) : [{ type: 'text' as const, text: 'No changes right now.', tone: 'muted' as const, small: true }]),
      ...(searching ? [] : unread),
    ],
  })

  // Pull requests, for a tab that shows the space's own repos (a subagent's shows only its worktree).
  if (!input.repos.length) return parts
  const listed = input.listedAt !== undefined ? ago(input.listedAt, input.now) : undefined
  const asOf = listed && (input.fetchFailed ? `Open on GitHub when it last answered, ${listed}. Newest first.` : `Open on GitHub as of your last Fetch, ${listed}. Newest first.`)
  // Why there's no list yet.
  const unlisted = input.repos.every((r) => r.offGitHub)
    ? `${input.repos.length === 1 ? 'This repo isn’t' : 'These repos aren’t'} on GitHub, so there are no pull requests to show.`
    : input.fetchFailed
      ? 'Open pull requests show here once a Fetch reaches GitHub.'
      : 'Press Fetch above to see this repo’s open pull requests. Nothing is asked of GitHub until you do.'
  parts.push({
    type: 'section',
    title: 'Pull requests',
    key: 'prs',
    fold: 'fold',
    open: folded('prs', true),
    ...(fetched && { badges: count(prs.length) }),
    children: !fetched
      ? [{ type: 'empty', text: unlisted }]
      : [
          ...(asOf && !searching ? [{ type: 'text' as const, text: asOf, tone: 'muted' as const, small: true }] : []),
          ...(prs.length ? shownRows(prs, 'prs', input) : [{ type: 'text' as const, text: 'No open pull requests.', tone: 'muted' as const, small: true }]),
        ],
  })

  // Branches with no pull request: folded unless the user opened it.
  if (local.length) {
    const pushed = local.length - onlyHere
    parts.push({
      type: 'section',
      title: pushed ? 'No pull request yet' : 'Not on GitHub yet',
      key: 'local',
      fold: 'fold',
      open: folded('local', false),
      badges: count(local.length),
      children: [
        {
          type: 'text',
          text: pushed
            ? `${plural(onlyHere, 'branch')} only on this computer, and ${pushed} on GitHub with no pull request. Newest first.`
            : `${onlyHere === 1 ? 'A branch' : 'Branches'} only on this computer, never pushed. Newest first.`,
          tone: 'muted',
          small: true,
        },
        ...shownRows(local, 'local', input),
      ],
    })
  }
  return parts
}
