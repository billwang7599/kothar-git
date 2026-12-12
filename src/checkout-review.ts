// A checkout's review in the Git pop-out, laid out as the stack pop-out reviews a branch (branch-review.ts) and as
// a pull request page has it: Overview (what it's for, where it stands, its files), Files changed (every file's diff
// in one scroll, each with a Read tick, folding once ticked) and Commits (each commit's own diff, only when it has
// any). Work not committed yet is part of Files changed, marked so. A subagent's copy counts only its own work: the
// state it's drawn from is counted from its own start (RepoState.forkPoint).
import type { ExtensionDiffAnnotation, ExtensionListItem, ExtensionView } from '@kothar/extension-api'
import type { Commit } from './branch-reads.ts'
import { commitsView, type ReviewTab } from './branch-review.ts'
import { countText, type Problem } from './checks.ts'
import type { FileChange } from './numstat.ts'
import { diffRows, viewComments, type Group, type ReviewComment } from './review.ts'

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`

// One file's row in the review: a file changed both committed and since has two, each with its own diff.
export type ReviewFile = { group: Group; file: FileChange; twice: boolean }

// A file's section, its fold and its Read tick are keyed by its group and path.
export const sectionKeyOf = (group: Group, path: string) => `${group}:${path}`
export function sectionOf(key: string): { group: Group; file: string } | undefined {
  const at = key.indexOf(':')
  const group = key.slice(0, at)
  if (group !== 'uncommitted' && group !== 'committed') return undefined
  return { group, file: key.slice(at + 1) }
}

// A file's diff actions carry the file they're about after an @, as one scroll holds many diffs: comment@<key>.
export const fileAction = (name: string, key: string) => `${name}@${key}`
export function splitAction(name: string): { name: string; key?: string } {
  const at = name.indexOf('@')
  return at < 0 ? { name } : { name: name.slice(0, at), key: name.slice(at + 1) }
}

// The diffs of a checkout's files, by section key, or why they couldn't be read.
export type ReviewDiffs = Map<string, string> | { error: string }

export type CheckoutReview = {
  path: string
  tab: ReviewTab
  rows: ReviewFile[]
  // Files past FILES_MAX a group, left out.
  more: number
  commits: Commit[]
  moreCommits: number
  summary: string
  // What to do with a finished subagent's work, in one line.
  decide?: string
  // The checks' lines for Overview: their run or results, and problems in files the change didn't touch.
  checks: ExtensionView[]
  problems: Map<string, { problem: Problem; index: number }[]>
  // The results are from before the latest change, so problems can't go under their lines.
  stale: boolean
  comments: ReviewComment[]
  diffs: ReviewDiffs | undefined
  folds: Map<string, boolean>
  goTo?: { file: string; key: string }
  // A line a file link named, in the section it's in.
  line?: { file: string; key: string; line: number }
  onDisk: (file: string) => boolean
  commit?: { sha: string; diff: string | { error: string } | undefined }
  // What an empty checkout says.
  empty: ExtensionView
}

const countsOf = (f: FileChange) =>
  f.binary ? 'binary' : f.untracked ? 'new' : f.whitespace ? 'whitespace only' : `+${f.added ?? 0} −${f.removed ?? 0}`
const labelOf = (f: FileChange) => (f.from ? `${f.from} → ${f.path}` : f.path)
const STAGED = { all: 'staged', part: 'partly staged' }
export const NOT_COMMITTED = 'not committed'

// Overview, Files and Commits; Commits only when the checkout has commits of its own.
export function checkoutTabs(tab: ReviewTab, files: number, commits: number): ExtensionView {
  return {
    type: 'segmented',
    label: 'Show',
    value: tab,
    action: 'stack-tab',
    options: [
      { value: 'overview', label: 'Overview' },
      { value: 'files', label: `Files ${files}` },
      ...(commits ? [{ value: 'commits', label: `Commits ${commits}` }] : []),
    ],
  }
}

const readCount = (rows: ReviewFile[]) => `${rows.filter((r) => r.file.viewed).length} of ${rows.length} read`

// A file's marks: what kind of change it is, the checks' problems and the comments on it.
function marksOf(r: ReviewFile, review: Pick<CheckoutReview, 'problems' | 'comments'>, read = false): NonNullable<ExtensionListItem['badges']> {
  const marks: NonNullable<ExtensionListItem['badges']> = []
  if (r.group === 'uncommitted') marks.push({ text: NOT_COMMITTED, tone: 'muted' })
  if (r.file.staged) marks.push({ text: STAGED[r.file.staged], tone: 'faint' })
  if (r.file.generated) marks.push({ text: r.file.generated, tone: 'faint' })
  const problems = r.group === 'uncommitted' || !r.twice ? (review.problems.get(r.file.path) ?? []) : []
  if (problems.length) {
    const found = problems.map((p) => p.problem)
    marks.push({ text: countText(found), tone: found.some((p) => p.severity === 'error') ? 'error' : found.some((p) => p.severity === 'warning') ? 'warning' : 'muted' })
  }
  const comments = review.comments.filter((c) => c.group === r.group && c.file === r.file.path).length
  if (comments) marks.push({ text: `${comments}`, tone: 'accent', hint: plural(comments, 'comment') })
  if (read) marks.push({ text: 'read', tone: 'faint' })
  return marks
}

// Overview: what the work is for, what to do with it, the checks, and its files, each opening its diff in Files.
export function checkoutOverview(review: CheckoutReview): ExtensionView[] {
  const { rows } = review
  const files: ExtensionView[] = rows.length
    ? [
        { type: 'row', justify: 'between', children: [{ type: 'heading', text: 'Files changed' }, { type: 'text', text: readCount(rows), tone: 'muted', small: true }] },
        {
          type: 'list',
          label: 'Files changed',
          items: rows.map((r) => ({
            key: sectionKeyOf(r.group, r.file.path),
            label: labelOf(r.file),
            path: true,
            detail: countsOf(r.file),
            badges: marksOf(r, review, !!r.file.viewed),
            action: { name: 'stack-goto', value: sectionKeyOf(r.group, r.file.path) },
          })),
        },
        ...(review.more ? [{ type: 'text' as const, text: `and ${plural(review.more, 'more file')}`, tone: 'muted' as const, small: true }] : []),
      ]
    : [review.empty]
  return [
    ...(review.summary ? [{ type: 'text' as const, text: review.summary }] : []),
    ...(review.decide ? [{ type: 'text' as const, text: review.decide, tone: 'muted' as const, small: true }] : []),
    ...review.checks,
    ...files,
  ]
}

// Diffs past this many lines in all start folded, so a checkout of hundreds of files opens at once.
export const CHECKOUT_LINE_BUDGET = 6000
const DIFF_MAX_LINES = 800

const isOpen = (r: ReviewFile, folds: Map<string, boolean>) => folds.get(sectionKeyOf(r.group, r.file.path)) ?? (!r.file.viewed && !r.file.generated)

// One file's diff, with its comments, its problems under their lines, and its lines opening in the editor.
function fileDiff(review: CheckoutReview, r: ReviewFile, key: string, text: string): ExtensionView {
  const comments = review.comments.filter((c) => c.group === r.group && c.file === r.file.path)
  const problems = review.stale ? [] : (review.problems.get(r.file.path) ?? [])
  const annotations: ExtensionDiffAnnotation[] = problems.map(({ problem: p, index }) => ({
    line: p.line,
    ...(p.column !== undefined && { column: p.column }),
    severity: p.severity,
    message: p.message,
    source: p.source,
    ...(p.rule && { rule: p.rule }),
    id: String(index),
  }))
  const line = review.line?.file === key ? review.line : undefined
  return {
    type: 'diff',
    key: `${review.path}\n${r.group}\n${r.file.path}`,
    text,
    comments: viewComments(diffRows(text), comments),
    comment: fileAction('comment', key),
    remove: 'uncomment',
    maxLines: DIFF_MAX_LINES,
    ...(review.onDisk(r.file.path) && { open: fileAction('edit', key) }),
    ...(annotations.length && {
      annotations,
      annotationButton: { label: 'Comment', action: fileAction('problem-comment', key), hint: 'Add to your review comments' },
      jump: 'jump',
    }),
    viewed: fileAction('viewed', key),
    ...(line && { goTo: { key: line.key, line: line.line } }),
  }
}

// Files changed: every file's diff in one scroll, each a section that folds, with its Read tick on its header.
export function checkoutFiles(review: CheckoutReview): ExtensionView[] {
  const { rows, diffs, folds, goTo } = review
  if (!rows.length) return [review.empty]
  if (diffs && 'error' in diffs) return [{ type: 'text', text: `Couldn’t read the changes: ${diffs.error}`, tone: 'error', small: true }]
  const anyOpen = rows.some((r) => isOpen(r, folds))
  let budget = CHECKOUT_LINE_BUDGET
  const sections = rows.map((r): ExtensionView => {
    const key = sectionKeyOf(r.group, r.file.path)
    const open = isOpen(r, folds)
    const text = diffs?.get(key)
    const lines = text ? text.split('\n').length : 0
    // Within the budget, or opened by the user: its diff comes now. Past it, a folded section, read when opened.
    const shown = text !== undefined && (budget > 0 || folds.get(key) === true || goTo?.file === key)
    if (shown) budget -= lines
    const children: ExtensionView[] =
      diffs === undefined
        ? [{ type: 'text', text: 'Reading…', tone: 'faint', small: true }]
        : text === undefined
          ? [{ type: 'empty', text: r.file.binary ? 'A binary file: no lines to show.' : r.file.whitespace ? 'Only whitespace changed, and whitespace changes are hidden.' : 'No changes to show.' }]
          : shown && text.includes('\n@@')
            ? [fileDiff(review, r, key, text), ...(review.stale ? staleProblems(review, r) : [])]
            : shown
              ? [{ type: 'empty', text: r.file.binary ? 'A binary file: no lines to show.' : 'Only its name or mode changed.' }]
              : [{ type: 'text', text: 'Reading…', tone: 'faint', small: true }]
    const read = !!r.file.viewed
    return {
      type: 'section',
      title: labelOf(r.file),
      key,
      open: open && (shown || folds.get(key) === true || text === undefined),
      fold: 'stack-fold',
      ...(goTo?.file === key && { goTo: goTo.key }),
      badges: [{ text: countsOf(r.file), tone: 'faint' }, ...marksOf(r, review)],
      buttons: [
        {
          type: 'button',
          label: read ? 'Mark as unread' : 'Mark as read',
          icon: 'check',
          pressed: read,
          action: { name: 'viewed', value: { path: review.path, group: r.group, file: r.file.path } },
        },
      ],
      children,
    }
  })
  return [
    {
      type: 'row',
      justify: 'between',
      children: [
        { type: 'text', text: readCount(rows), tone: 'muted', small: true },
        {
          type: 'button',
          label: anyOpen ? 'Collapse all' : 'Expand all',
          icon: anyOpen ? 'collapse' : 'expand',
          variant: 'ghost',
          action: { name: 'stack-fold-all', value: anyOpen },
        },
      ],
    },
    ...sections,
    ...(review.more ? [{ type: 'text' as const, text: `and ${plural(review.more, 'more file')}`, tone: 'muted' as const, small: true }] : []),
  ]
}

// Problems found before the latest change, listed under the diff since their lines may have moved.
function staleProblems(review: CheckoutReview, r: ReviewFile): ExtensionView[] {
  const problems = review.problems.get(r.file.path) ?? []
  if (!problems.length) return []
  return [
    { type: 'text', text: 'Problems in this file · from before the latest change', tone: 'warning', small: true },
    {
      type: 'list',
      label: 'Problems in this file',
      items: problems.map(({ problem: p, index }) => ({
        key: `p${index}`,
        label: `Line ${p.line}`,
        description: p.message,
        detail: p.rule ? `${p.source} · ${p.rule}` : p.source,
        action: { name: 'open-problem', value: { path: review.path, file: p.file, line: p.line } },
      })),
    },
  ]
}

// The body under the tabs: Overview, Files changed or Commits.
export function checkoutBody(review: CheckoutReview): ExtensionView[] {
  if (review.tab === 'files') return checkoutFiles(review)
  if (review.tab === 'commits' && review.commits.length) {
    return commitsView({ commits: review.commits, more: review.moreCommits, files: [] }, review.commit?.sha, review.commit?.diff)
  }
  return checkoutOverview(review)
}
