// The stack pop-out's review of one branch, as a pull request page has it but read from local git alone, so it works
// offline: Overview (its summary, where it stands, its size and its files), Files changed (every file's diff in one
// scroll, each with a Read tick, folding once ticked) and Commits (each commit's own diff). With gh, a pull request's
// number and checks only add to it. A stack, opened with no branch picked, gets an overview of every branch.
import { createHash } from 'node:crypto'
import type { ExtensionListItem, ExtensionStorage, ExtensionTone, ExtensionView } from '@kothar/extension-api'
import { splitDiff, type BranchDiffs, type BranchReads } from './branch-reads.ts'
import type { BranchPr } from './gh-extras.ts'
import { generatedKind } from './less-noise.ts'
import type { FileChange } from './numstat.ts'
import { HERE_BADGE, unpushed, type BranchGroup } from './stack-view.ts'
import type { Branch } from './stacks.ts'

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : /(s|sh|ch|x)$/.test(one) ? 'es' : 's'}`

export type ReviewTab = 'overview' | 'files' | 'commits'
export const REVIEW_TABS: ReviewTab[] = ['overview', 'files', 'commits']

// What the branch needs before it can go in, in one word or three: the most pressing first.
export type BranchStatus = { text: string; tone: ExtensionTone; hint?: string }
export function branchStatus(b: Branch, options: { clash?: boolean; pr?: BranchPr; below?: string; baseName?: string }): BranchStatus {
  const base = options.baseName ?? 'main'
  if (b.merged) return { text: `Already in ${base}`, tone: 'muted' }
  if (options.clash) return { text: 'Clashes', tone: 'error', hint: `Its changes clash with ${options.below ?? base}’s, so it needs updating first` }
  if (options.pr?.checks === 'failing') return { text: 'Checks failing', tone: 'error' }
  if (!b.local) return { text: 'Not on this Mac', tone: 'muted' }
  if (unpushed(b)) return { text: 'Not pushed', tone: 'warning' }
  if (options.pr?.checks === 'running') return { text: 'Checks running', tone: 'muted' }
  return { text: 'Ready', tone: 'success' }
}

const linesOf = (files: FileChange[]) => {
  const added = files.reduce((n, f) => n + (f.added ?? 0), 0)
  const removed = files.reduce((n, f) => n + (f.removed ?? 0), 0)
  return `+${added} −${removed}`
}

// "3 files · +40 −2 · 2 commits"
export function sizeText(reads: BranchReads): string {
  const commits = reads.commits.length + reads.more
  return [plural(reads.files.length, 'file'), linesOf(reads.files), plural(commits, 'commit')].join(' · ')
}

// Overview, Files and Commits, as one segmented control under the branch's title.
export function tabsView(tab: ReviewTab, reads: BranchReads | undefined): ExtensionView {
  const files = reads?.files.length
  const commits = reads ? reads.commits.length + reads.more : undefined
  return {
    type: 'segmented',
    label: 'Show',
    value: tab,
    action: 'stack-tab',
    options: [
      { value: 'overview', label: 'Overview' },
      { value: 'files', label: files === undefined ? 'Files' : `Files ${files}` },
      { value: 'commits', label: commits === undefined ? 'Commits' : `Commits ${commits}` },
    ],
  }
}

const countsOf = (f: FileChange) => (f.binary ? 'binary' : `+${f.added ?? 0} −${f.removed ?? 0}`)
const fileLabel = (f: FileChange) => (f.from ? `${f.from} → ${f.path}` : f.path)

// The files the user ticked as read on a branch, kept in the space's storage. Each tick holds a fingerprint of the
// file's diff, so a file that changed since shows unread again.
export const BRANCH_VIEWED_FILE = 'branch-viewed.json'
export type BranchViewed = Record<string, string>
export const branchViewKey = (repo: string, branch: string, file: string) => `${repo}\n${branch}\n${file}`
export const fingerprintOf = (diff: string) => createHash('sha1').update(diff).digest('hex').slice(0, 16)

export function loadBranchViewed(storage: ExtensionStorage): BranchViewed {
  try {
    const saved = JSON.parse(storage.read(BRANCH_VIEWED_FILE) ?? '{}')
    return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {}
  } catch {
    return {}
  }
}

export function saveBranchViewed(storage: ExtensionStorage, viewed: BranchViewed) {
  if (Object.keys(viewed).length) storage.write(BRANCH_VIEWED_FILE, `${JSON.stringify(viewed, null, 2)}\n`)
  else storage.remove(BRANCH_VIEWED_FILE)
}

// The files on this branch ticked as read and unchanged since.
export function viewedFiles(viewed: BranchViewed, repo: string, branch: string, diffs: BranchDiffs | undefined): Set<string> {
  const read = new Set<string>()
  if (!diffs) return read
  for (const [path, diff] of diffs) if (viewed[branchViewKey(repo, branch, path)] === fingerprintOf(diff)) read.add(path)
  return read
}

const readCount = (files: FileChange[], read: Set<string>) => `${files.filter((f) => read.has(f.path)).length} of ${files.length} read`

export type OverviewOptions = {
  status: BranchStatus
  summary: string
  // Where it stands against origin and the branch below, in words (standsText).
  stands: string
  read: Set<string>
}

// The branch's one status line under its title: what it needs as a mark, then its size.
export function statusRow(status: BranchStatus, reads: BranchReads | undefined): ExtensionView {
  return {
    type: 'row',
    children: [{ type: 'badge', text: status.text, tone: status.tone }, ...(reads ? [{ type: 'text' as const, text: sizeText(reads), tone: 'muted' as const, small: true }] : [])],
  }
}

// Overview: what the branch is for, where it stands, and its files, each opening its diff in Files.
export function overviewView(reads: BranchReads, options: OverviewOptions): ExtensionView[] {
  const files: ExtensionView[] = reads.files.length
    ? [
        { type: 'row', justify: 'between', children: [{ type: 'heading', text: 'Files changed' }, { type: 'text', text: readCount(reads.files, options.read), tone: 'muted', small: true }] },
        {
          type: 'list',
          label: 'Files changed',
          items: reads.files.map((f) => ({
            key: f.path,
            label: fileLabel(f),
            path: true,
            detail: countsOf(f),
            ...(options.read.has(f.path) && { badges: [{ text: 'read', tone: 'faint' as const }] }),
            action: { name: 'stack-goto', value: f.path },
          })),
        },
      ]
    : [{ type: 'empty', text: 'It changes no files.' }]
  return [
    ...(options.summary ? [{ type: 'text' as const, text: options.summary }] : []),
    ...(options.status.hint ? [{ type: 'text' as const, text: options.status.hint, tone: options.status.tone, small: true }] : []),
    { type: 'text', text: options.stands, tone: 'muted', small: true },
    ...files,
  ]
}

// Diffs past this many lines in all start folded, so a branch of hundreds of files opens at once; each is read when
// the user opens it.
export const FILES_LINE_BUDGET = 6000

export type FilesOptions = {
  repo: string
  branch: Branch
  diffs: BranchDiffs | { error: string } | undefined
  read: Set<string>
  // The user's own folds by file: open (true) or folded (false). A file without one is open unless it's read or a
  // generated file.
  folds: Map<string, boolean>
  // The file to scroll to, and a key that's new each time the user asks.
  goTo?: { file: string; key: string }
}

const openByDefault = (f: FileChange, read: Set<string>) => !read.has(f.path) && !generatedKind(f.path)
export const isOpen = (f: FileChange, options: Pick<FilesOptions, 'read' | 'folds'>) => options.folds.get(f.path) ?? openByDefault(f, options.read)

// The one button over every file: Collapse all while any is open, else Expand all.
const foldAll = (anyOpen: boolean): ExtensionView => ({
  type: 'button',
  label: anyOpen ? 'Collapse all' : 'Expand all',
  icon: anyOpen ? 'collapse' : 'expand',
  variant: 'ghost',
  action: { name: 'stack-fold-all', value: anyOpen },
})

// Files changed: every file's diff in one scroll, each a section that folds, with its Read tick on its header.
export function filesView(reads: BranchReads, options: FilesOptions): ExtensionView[] {
  const { diffs } = options
  if (!reads.files.length) return [{ type: 'empty', text: 'No files changed.' }]
  if (diffs && 'error' in diffs) return [{ type: 'text', text: `Couldn’t read the changes: ${diffs.error}`, tone: 'error', small: true }]
  const anyOpen = reads.files.some((f) => isOpen(f, options))
  let budget = FILES_LINE_BUDGET
  const sections = reads.files.map((f): ExtensionView => {
    const read = options.read.has(f.path)
    const open = isOpen(f, options)
    const text = diffs?.get(f.path)
    const lines = text ? text.split('\n').length : 0
    // Within the budget, or opened by the user: its diff comes now. Past it, a folded section, read when opened.
    const shown = text !== undefined && (budget > 0 || options.folds.get(f.path) === true || options.goTo?.file === f.path)
    if (shown) budget -= lines
    const kind = generatedKind(f.path)
    const children: ExtensionView[] =
      diffs === undefined
        ? [{ type: 'text', text: 'Reading…', tone: 'faint', small: true }]
        : text === undefined
          ? [{ type: 'empty', text: f.binary ? 'A binary file: no lines to show.' : 'No changes to show.' }]
          : shown && text.includes('\n@@')
            ? [{ type: 'diff', key: `${options.branch.tip}\n${f.path}`, text, maxLines: 800 }]
            : shown
              ? [{ type: 'empty', text: f.binary ? 'A binary file: no lines to show.' : 'Only its name or mode changed.' }]
              : [{ type: 'text', text: 'Reading…', tone: 'faint', small: true }]
    return {
      type: 'section',
      title: fileLabel(f),
      key: f.path,
      open: open && (shown || options.folds.get(f.path) === true),
      fold: 'stack-fold',
      ...(options.goTo?.file === f.path && { goTo: options.goTo.key }),
      badges: [{ text: countsOf(f), tone: 'faint' }, ...(kind ? [{ text: kind, tone: 'faint' as const }] : [])],
      buttons: [
        {
          type: 'button',
          label: read ? 'Mark as unread' : 'Mark as read',
          icon: 'check',
          pressed: read,
          action: { name: 'stack-viewed', value: f.path },
        },
      ],
      children,
    }
  })
  return [
    {
      type: 'row',
      justify: 'between',
      children: [{ type: 'text', text: readCount(reads.files, options.read), tone: 'muted', small: true }, foldAll(anyOpen)],
    },
    ...sections,
  ]
}

// A commit's diff, one titled block per file, so a commit of several files says which is which.
function commitFiles(sha: string, diff: string): ExtensionView[] {
  return [...splitDiff(diff)].map(([path, text]) => ({
    type: 'section',
    title: path,
    key: `${sha}\n${path}`,
    children: [
      text.includes('\n@@')
        ? { type: 'diff', key: `commit\n${sha}\n${path}`, text, maxLines: 800 }
        : { type: 'empty', text: 'Only its name, mode or binary content changed.' },
    ],
  }))
}

// Commits: newest first; the picked one's own diff under the list.
export function commitsView(reads: BranchReads, picked: string | undefined, diff: string | { error: string } | undefined): ExtensionView[] {
  if (!reads.commits.length) return [{ type: 'empty', text: 'No commits of its own.' }]
  const shown: ExtensionView[] =
    diff === undefined
      ? []
      : typeof diff === 'object'
        ? [{ type: 'text', text: `Couldn’t read the commit: ${diff.error}`, tone: 'error', small: true }]
        : diff.trim()
          ? commitFiles(picked ?? '', diff)
          : [{ type: 'empty', text: 'This commit changes no lines.' }]
  return [
    {
      type: 'list',
      label: 'Commits',
      items: reads.commits.map((c) => ({
        key: c.sha,
        label: c.subject || c.sha,
        wrap: true,
        detail: c.sha,
        selected: c.sha === picked,
        action: { name: 'stack-commit', value: c.sha },
      })),
    },
    ...(reads.more ? [{ type: 'text' as const, text: `and ${plural(reads.more, 'more commit')}`, tone: 'muted' as const, small: true }] : []),
    ...shown,
  ]
}

// The stack's overview, read for at most this many branches from the top; the rest are listed by name.
export const STACK_READ_MAX = 40
export const WHOLE_STACK = 'stack-overview'

export type StackRow = { branch: Branch; reads?: BranchReads; status?: BranchStatus }

// Every branch of a stack, top first, each with its size and what it needs: a stack read like one review.
export function stackOverview(group: BranchGroup, rows: StackRow[], options: { title: (b: Branch) => string; pr: (b: Branch) => BranchPr | undefined; baseName?: string }): ExtensionView {
  const n = group.branches.length
  // How the branches stand, most first: "3 ready · 1 not pushed".
  const counts = new Map<string, number>()
  for (const r of rows) if (r.status) counts.set(r.status.text, (counts.get(r.status.text) ?? 0) + 1)
  const tally = [...counts].sort((a, b) => b[1] - a[1]).map(([text, count]) => `${count} ${text.charAt(0).toLowerCase()}${text.slice(1)}`)
  const line = [`Builds on ${options.baseName ?? 'main'}, bottom first`, ...tally].join(' · ')
  const items = rows.map(({ branch: b, reads, status }, i): ExtensionListItem => {
    const pr = options.pr(b)
    return {
      key: b.name,
      label: options.title(b),
      wrap: true,
      description: [`${n - i} of ${n}`, ...(reads ? [sizeText(reads)] : [b.name])].join(' · '),
      badges: [
        ...(status ? [{ text: status.text, tone: status.tone, ...(status.hint && { hint: status.hint }) }] : []),
        ...(b.here ? [HERE_BADGE] : []),
        ...(pr ? [{ text: `#${pr.number}`, tone: 'faint' as const }] : []),
      ],
      action: { name: 'stack-branch', value: b.name },
    }
  })
  return {
    type: 'stack',
    gap: 'normal',
    children: [
      { type: 'heading', text: 'Whole stack' },
      { type: 'text', text: line, tone: 'muted', small: true },
      { type: 'list', label: 'Branches of the stack', items },
    ],
  }
}

// The stack's own row at the top of the side list, chosen when no branch is.
export function wholeStackRow(group: BranchGroup, chosen: boolean): ExtensionListItem {
  return { key: WHOLE_STACK, label: 'Whole stack', description: plural(group.branches.length, 'branch'), selected: chosen, action: { name: WHOLE_STACK } }
}
