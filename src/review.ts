import type { ExtensionDiffComment, ExtensionStorage } from '@kothar/extension-api'

// Review comments: the user's notes on lines of a diff in the Git tab or its pop-out, kept as a plain JSON file in
// the space's folder until "Send N comments" hands them all to the space's agent in one message.

export const COMMENTS_FILE = 'review-comments.json'
// Each batch sent, appended, so a sent comment isn't lost.
export const SENT_FILE = 'review-sent.jsonl'

export type Group = 'uncommitted' | 'committed'

// Which lines a comment is on: numbers in the new file ('new', for added and unchanged lines) or, for a range of only
// removed lines, in the old one. quote: those lines as the diff showed them, so the agent sees what the user saw.
export type ReviewComment = {
  id: string
  // The checkout or worktree the diff is from (RepoState.target.path), and the file in it.
  path: string
  group: Group
  file: string
  side: 'new' | 'old'
  start: number
  end: number
  // The first and last line picked, by their numbers in the old and the new file (a removed line has only old, an added
  // one only new), to find them again in a diff drawn later.
  from: LineId
  to: LineId
  quote: string
  text: string
  at: string
  // A comment on a branch's own changes in the stack pop-out, rather than on a worktree's: the branch, the tip it had
  // when the comment was written, and the commit, when it was on one commit's diff (Commits). path is then the repo
  // the branch was read from.
  branch?: string
  tip?: string
  commit?: string
  // What the path was when it was written, so a comment still says what it was about once that's gone: the user's folder
  // a worktree is of, and the subagent whose worktree it is. None in comments saved before Git 1.1.1.
  folder?: string
  worker?: string
}

// The stack pop-out's comments and the worktree review's are kept in one file but never mixed: each review shows,
// counts and sends only its own.
export const onBranch = (c: Pick<ReviewComment, 'branch'>) => typeof c.branch === 'string'

export const commentIdAt = (now: Date) => `c${now.getTime().toString(36)}${Math.random().toString(36).slice(2, 6)}`

export type LineId = { old?: number; new?: number }

export type DiffRow = { text: string; old?: number; new?: number; commentable: boolean }

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/

// The same lines and numbers the UI's diff view draws (diff-view.tsx diffLines), so its indexes mean the same here.
export function diffRows(text: string): DiffRow[] {
  let old = 0
  let now = 0
  let inHunk = false
  return text
    .replace(/\n$/, '')
    .split('\n')
    .map((line): DiffRow => {
      const hunk = line.match(HUNK)
      if (hunk) {
        old = Number(hunk[1])
        now = Number(hunk[2])
        inHunk = true
        return { text: line, commentable: false }
      }
      if (!inHunk || line.startsWith('\\')) return { text: line, commentable: false }
      if (line.startsWith('diff --git')) {
        inHunk = false
        return { text: line, commentable: false }
      }
      if (line.startsWith('+')) return { text: line, new: now++, commentable: true }
      if (line.startsWith('-')) return { text: line, old: old++, commentable: true }
      return { text: line, old: old++, new: now++, commentable: true }
    })
}

// Where a comment the UI sent (diff line indexes) sits in the files, or undefined for lines that can't take one.
export function anchorOf(rows: DiffRow[], start: number, end: number) {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end >= rows.length) return undefined
  const picked = rows.slice(start, end + 1).filter((r) => r.commentable)
  if (!picked.length) return undefined
  const newLines = picked.filter((r) => r.new !== undefined).map((r) => r.new!)
  const side: 'new' | 'old' = newLines.length ? 'new' : 'old'
  const numbers = side === 'new' ? newLines : picked.map((r) => r.old!)
  const id = (r: DiffRow): LineId => ({ ...(r.old !== undefined && { old: r.old }), ...(r.new !== undefined && { new: r.new }) })
  return {
    side,
    from: id(picked[0]!),
    to: id(picked.at(-1)!),
    start: Math.min(...numbers),
    end: Math.max(...numbers),
    quote: rows.slice(start, end + 1).map((r) => r.text).join('\n'),
  }
}

// Back from file lines to the diff's indexes, to draw a comment under its lines; undefined once they've left the diff or
// say something else now, so a comment never sits under words it wasn't written about.
export function rowsOf(rows: DiffRow[], comment: Pick<ReviewComment, 'from' | 'to'> & { quote?: string }) {
  if (!comment.from || !comment.to) return undefined
  const at = (id: LineId) => rows.findIndex((r) => r.commentable && r.old === id.old && r.new === id.new)
  const first = at(comment.from)
  const last = at(comment.to)
  if (first < 0 || last < first) return undefined
  // Without each line's + or −: one that's committed or merged since is still the same line.
  const words = (lines: string[]) => lines.map((l) => l.slice(1)).join('\n')
  if (comment.quote && words(rows.slice(first, last + 1).map((r) => r.text)) !== words(comment.quote.split('\n'))) return undefined
  return { start: first, end: last }
}

export const lineLabel = (c: Pick<ReviewComment, 'file' | 'side' | 'start' | 'end'>) => {
  const lines = c.start === c.end ? `line ${c.start}` : `lines ${c.start}–${c.end}`
  return `${c.file}, ${lines}${c.side === 'old' ? ' (removed)' : ''}`
}

// The comments for a diff view: each drawn under its lines, or listed above the diff once its lines are gone.
export function viewComments(rows: DiffRow[], comments: ReviewComment[]): ExtensionDiffComment[] {
  return comments.map((c) => {
    const at = rowsOf(rows, c)
    return at ? { id: c.id, text: c.text, ...at } : { id: c.id, text: c.text, label: lineLabel(c) }
  })
}

// Comments as saved, and whether the whole file could be read: a cut-off file, or an entry that isn't a comment, can't.
function parseComments(text: string): { comments: ReviewComment[]; whole: boolean } {
  try {
    const saved: unknown = JSON.parse(text)
    if (!Array.isArray(saved)) return { comments: [], whole: false }
    const comments = saved.filter((c) => ['id', 'text', 'path', 'file'].every((key) => typeof c?.[key] === 'string'))
    return { comments, whole: comments.length === saved.length }
  } catch {
    return { comments: [], whole: false }
  }
}

export const loadComments = (storage: ExtensionStorage): ReviewComment[] => parseComments(storage.read(COMMENTS_FILE) ?? '[]').comments

// A file that couldn't be read whole is kept beside the new one, under the first free name, before it's written over.
export const damagedFile = (n: number) => `review-comments-damaged${n > 1 ? `-${n}` : ''}.json`
function setAsideDamaged(storage: ExtensionStorage) {
  const text = storage.read(COMMENTS_FILE)
  if (!text?.trim() || parseComments(text).whole) return
  let n = 1
  while (storage.read(damagedFile(n)) !== undefined) n++
  storage.write(damagedFile(n), text)
}

export function saveComments(storage: ExtensionStorage, comments: ReviewComment[]) {
  setAsideDamaged(storage)
  if (comments.length) storage.write(COMMENTS_FILE, `${JSON.stringify(comments, null, 2)}\n`)
  else storage.remove(COMMENTS_FILE)
}

// What each checkout is, for the message: its folder's name, its branch, and whose it is.
export type ReviewTarget = { path: string; repo: string; branch?: string; worker?: string }

const quoteBlock = (text: string) => ['```diff', ...text.split('\n'), '```']

// One message to the space's agent with every comment, grouped by checkout (or branch) and file, asking it to apply
// them all. A branch's comments name the branch, since they're on its own changes, not on what a folder has out.
// One whose worktree is gone, or was written before the space had one, says so, so the agent looks for the lines where
// they are now rather than in a folder that isn't there.
type Sent = ReviewComment & { movedFrom?: string; gone?: 'removed' | 'left' }
const FIND_LINES = "Find the quoted lines where they are now and make the changes there. If they aren't anywhere, say so instead of guessing."
function goneWords({ path, branch, worker, folder, gone }: Sent) {
  const was = gone === 'removed' ? `it was at ${path}` : `it's at ${path}, which isn't part of this space any more: change nothing there`
  if (branch) return `Branch ${branch}, in a repo this space no longer has (${was}). ${FIND_LINES}`
  if (gone === 'left') return `A folder this space no longer has (${was}). ${FIND_LINES}`
  return `${worker ? `Subagent "${worker}"'s worktree` : 'A worktree'}${folder ? ` of ${folder}` : ''} that's gone (${was}). Its work may be merged by now. ${FIND_LINES}`
}
export function reviewMessage(comments: Sent[], targets: ReviewTarget[]): string {
  const total = comments.length
  const lines = [
    `Please apply ${total === 1 ? 'this review comment' : `all ${total} of these review comments`} on the changes, then say briefly what you changed. Each one quotes the diff lines it's about.`,
  ]
  const byWhere = new Map<string, Sent[]>()
  for (const c of comments) {
    const key = `${c.path}\n${c.branch ?? ''}\n${c.movedFrom ?? ''}`
    byWhere.set(key, [...(byWhere.get(key) ?? []), c])
  }
  let n = 0
  for (const list of byWhere.values()) {
    const { path, branch: onBranch, movedFrom, gone } = list[0]!
    const target = targets.find((t) => t.path === path)
    const branch = target?.branch ? ` on branch ${target.branch}` : ''
    const moved = movedFrom ? ` These were written on ${movedFrom}, before this space had its own worktree: make the changes in the worktree. If the quoted lines aren't there, say so.` : ''
    const where = gone
      ? goneWords(list[0]!)
      : onBranch
        ? `Branch ${onBranch} in ${target?.repo ?? path}, at ${path}. These are on that branch's own changes: make them on ${onBranch} and commit them there, not on whatever the folder has checked out.`
        : target?.worker
          ? `Subagent "${target.worker}"'s ${target.repo} worktree${branch}, at ${path}. Make these changes there, on that branch, not in the space's own worktree.`
          : `${target?.repo ?? path}${branch}, at ${path}.${moved}`
    lines.push('', `## ${where}`)
    const ordered = [...list].sort((a, b) => a.file.localeCompare(b.file) || a.start - b.start)
    for (const c of ordered) {
      n++
      const kind = c.commit
        ? `in commit ${c.commit}`
        : c.branch
          ? `branch change${c.tip ? ` as of ${c.tip.slice(0, 7)}` : ''}`
          : c.group === 'uncommitted'
            ? 'uncommitted change'
            : 'committed change'
      lines.push('', `${n}. ${lineLabel(c)} (${kind}):`, ...quoteBlock(c.quote), c.text)
    }
  }
  return lines.join('\n')
}
