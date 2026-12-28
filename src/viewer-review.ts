// The one review (REVIEW): a worktree, a pull request or a branch, opened from the Git tab, straight on its changed
// files and their diffs. Its top says in plain words what this is, what it's compared with, how big it is, and whether
// it's on GitHub or only on this computer; a branch in a stack shows only its own changes, and says so. The user reads
// diffs, ticks files read (a file that changes afterwards shows only what's new), comments on lines and sends every
// waiting comment to the space's agent in one message. Commits are a quieter second way to see the same changes.
// Nothing here changes the repo, and nothing reaches the network: anything else is asked of the agent in chat.
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { ChatDetail, ExtensionAction, ExtensionHost, ExtensionListItem, ExtensionStorage, ExtensionView } from '@kothar/extension-api'
import { belowOf, splitDiff, type Commit, type createBranchReads } from './branch-reads.ts'
import type { BranchPr } from './gh-extras.ts'
import { unchangedFileView, type LinkedFile } from './file-links.ts'
import { blobDiff, DIFF_CONTEXT, fingerprints, generatedKind, keepBlob, loadReadAt, loadViewed, PLAIN_NAMES, saveReadAt, saveViewed, viewKey } from './less-noise.ts'
import type { FileChange } from './numstat.ts'
import { diffOf, errorText, FILES_MAX, git, tryGit, type RepoState, type Target } from './repo-state.ts'
import { anchorOf, commentIdAt, diffRows, lineLabel, loadComments, reviewMessage, saveComments, SENT_FILE, viewComments, type Group, type ReviewComment, type ReviewTarget } from './review.ts'
import { stoppedNotice } from './stopped.ts'
import type { Branch, RepoStacks } from './stacks.ts'
import { placeComments, repoNow, type Waiting } from './waiting.ts'
import { ago, commentRow, commentsOn, DELETE_LISTED, inPlace, type ItemRef, plural, refOf, sameRef, worktreeSize, worktreeTitle } from './viewer-tab.ts'

type Run = ExtensionHost['run']

// Diffs past this many lines in all start folded, so a change of hundreds of files opens at once; each diff draws at
// most DIFF_MAX_LINES before its own Show more.
export const LINE_BUDGET = 6000
const DIFF_MAX_LINES = 800
// New files' diffs kept, the latest asked for, and how long each may be.
const NEW_DIFFS_MAX = 1000
const NEW_DIFF_CHARS = 200_000

// A file's place in the review: its group (a worktree's uncommitted or committed change; a branch's are committed)
// and its path. Its section, fold and Read tick are keyed by it.
export const fileKeyOf = (group: Group, path: string) => `${group}:${path}`

export type FileRow = {
  key: string
  group: Group
  file: FileChange
  // Read, and unchanged since.
  read: boolean
  // Read once and changed since: what it was read at, so only what's new can show.
  readAt?: string
  // Not committed, in a worktree that also has commits.
  loose: boolean
}

// What the review shows about the item open, whatever its kind.
type Model = {
  ref: ItemRef
  // The git folder its git runs in.
  repo: string
  title: string
  // Plain lines under the title: what this is and where it lives, what it's compared with, how big it is.
  what: string
  compared: string
  size: string
  branch?: string
  link?: { text: string; url: string }
  notices: ExtensionView[]
  rows: FileRow[]
  more: number
  diffs: Map<string, string> | { error: string } | undefined
  // Files whose diff shows only what changed since they were read; files whose read version git no longer has.
  since: Set<string>
  lost: Set<string>
  commits: Commit[]
  moreCommits: number
  // Lines can be opened in the editor: a worktree's files are on disk as shown.
  onDisk: boolean
  empty: string
  // The default branch, for a comment's message.
  tip?: string
}

// What a chat's review has open: the item, Changes or Commits, the commit picked, the user's folds, the file to
// scroll to, the files changed since read that the user asked to see whole, and how many times Show more was pressed.
type Open = { ref: ItemRef; view: 'changes' | 'commits'; commit?: string; folds: Map<string, boolean>; goTo?: { file: string; key: string }; whole: Set<string>; pages: number }

// A diff the review drew, by a fingerprint of what it was about and its exact text: a comment written on it lands on
// the lines the user saw, even if the files changed since.
type Shown = { ref: ItemRef; group: Group; file: string; text: string; commit?: string; tip?: string }
// The diffs a comment can still land on, per chat: every one of the review as last drawn, however many files it has, and
// the latest OLDER_MAX it drew before that (a diff that changed while the user typed, a review just left). Only the
// OPEN_CHATS chats drawn last keep a whole review; the others keep OLDER_MAX of it.
type Drawn = { open: Map<string, Shown>; older: Map<string, Shown> }
export const OLDER_MAX = 400
const OPEN_CHATS = 8
const newest = (map: Map<string, Shown>, max: number) => (map.size > max ? new Map([...map].slice(-max)) : map)

export const BRANCH_READ_FILE = 'branch-viewed.json'
// A branch file's Read tick: a fingerprint of its diff when read, and the blob it was read at (from the diff's index
// line), so a later change shows on its own. Older ticks hold the fingerprint alone.
const tickOf = (value: string | undefined) => {
  if (!value) return undefined
  const [fp, blob] = value.split(' ')
  return { fp: fp!, ...(blob && { blob }) }
}
export const diffFingerprint = (diff: string) => createHash('sha1').update(diff).digest('hex').slice(0, 16)
// The new side's blob of a file's diff ("index 1a2b3c4..5d6e7f8 100644"), or undefined for a deleted file.
export function newBlobOf(diff: string): string | undefined {
  const m = diff.match(/^index [0-9a-f]+\.\.([0-9a-f]+)/m)
  return m && !/^0+$/.test(m[1]!) ? m[1] : undefined
}
const branchTickKey = (repo: string, branch: string, file: string) => `${repo}\n${branch}\n${file}`
function loadJson(storage: ExtensionStorage, name: string): Record<string, string> {
  try {
    const saved = JSON.parse(storage.read(name) ?? '{}')
    return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {}
  } catch {
    return {}
  }
}
const saveJson = (storage: ExtensionStorage, name: string, value: Record<string, string>) =>
  Object.keys(value).length ? storage.write(name, `${JSON.stringify(value, null, 2)}\n`) : storage.remove(name)

// A waiting comment as a row of its own, where no diff shows it.
const commentItem = (c: Waiting) => commentRow(c, c.gone || c.movedFrom ? `${lineLabel(c)} · ${c.where}` : lineLabel(c))

const countsOf = (f: FileChange) => (f.binary ? (f.untracked ? 'new · binary' : 'binary') : f.untracked ? (f.added === undefined ? 'new' : `new · +${f.added}`) : f.whitespace ? 'whitespace only' : `+${f.added ?? 0} −${f.removed ?? 0}`)
const fileLabel = (f: FileChange) => (f.from ? `${f.from} → ${f.path}` : f.path)

export type ReviewDeps = {
  branchReads: ReturnType<typeof createBranchReads>
  // A worktree of the chat's space, read from git (shared with the tab), with its Read ticks marked.
  readWorktree: (host: ExtensionHost, chat: ChatDetail, path: string) => Promise<RepoState | undefined>
  stacksOf: (host: ExtensionHost, chatId: string, repo: string) => Promise<RepoStacks>
  prsOf: (host: ExtensionHost, repo: string) => Map<string, BranchPr> | undefined
  targets: (host: ExtensionHost, chatId: string) => Target[]
  storageOf: (host: ExtensionHost, chatId: string) => ExtensionStorage | undefined
  hidesWhitespace: (host: ExtensionHost, chatId: string) => boolean
  // Every panel of the space draws again: a comment shows in the tab and the review, the lead's and its subagents'.
  redrawSpace: (host: ExtensionHost, chatId: string) => void
  // Only this chat's review draws again, from what the tab last showed.
  redraw: (host: ExtensionHost, chatId: string) => void
  // Everything kept about the chat's repos goes, so the next draw reads git again.
  forget: (host: ExtensionHost, chatId: string) => void
  now: () => number
}

export function createViewerReview(deps: ReviewDeps) {
  const { branchReads, storageOf } = deps
  const opened = new Map<string, Open>()
  const shown = new Map<string, Drawn>()
  // Comments deleted lately, with where they stood, so Undo can put one back.
  const removed = new Map<string, { comment: ReviewComment; index: number }>()
  // Per space, the comment last deleted from a list (not under its lines, where the window offers Undo itself).
  const deleted = new Map<string, string>()
  // Per space, the last send, said in the tab and the review until the next comment.
  const sentAt = new Map<string, { count: number; at: number }>()
  // Per chat, a file a link opened that has no changes: shown as it is.
  const linked = new Map<string, LinkedFile>()
  // A worktree's committed diff by its fork point and HEAD: commits never change.
  const committedDiffs = new Map<string, Promise<Map<string, string>>>()
  let goTos = 0
  let links = 0

  const spaceOf = (host: ExtensionHost, chatId: string) => host.space(chatId)?.id
  // Comments waiting to be sent: every one saved in the space, each where it belongs now (waiting.ts). A subagent with a
  // worktree of its own has only that worktree's.
  const waiting = (host: ExtensionHost, chatId: string): Waiting[] => {
    const space = host.space(chatId)
    const storage = storageOf(host, chatId)
    if (!space || !storage) return []
    const saved = loadComments(storage)
    if (!saved.length) return []
    const targets = deps.targets(host, chatId)
    const placed = placeComments(saved, targets, space)
    const own = (space.workerCheckouts ?? []).some((w) => w.worker === chatId && targets.some((t) => t.path === w.path))
    return own ? placed.filter((c) => targets.some((t) => t.path === c.path)) : placed
  }
  // "Comment deleted" with Undo, after one was deleted from a list.
  const undoNotice = (host: ExtensionHost, chatId: string): ExtensionView[] => {
    const space = spaceOf(host, chatId)
    const gone = removed.get((space && deleted.get(space)) ?? '')
    if (!gone) return []
    return [{ type: 'notice', tone: 'info', text: 'Comment deleted.', buttons: [{ type: 'button', label: 'Undo', variant: 'normal', action: { name: 'comment', value: { id: gone.comment.id, text: gone.comment.text } } }] }]
  }
  const remember = (drawn: Map<string, Shown>, s: Shown) => {
    const fp = diffFingerprint(`${JSON.stringify(s.ref)}\n${s.group}\n${s.file}\n${s.commit ?? ''}\n${s.text}`)
    drawn.set(fp, s)
    return fp
  }
  const shownAs = (chatId: string, fp: string | undefined) => {
    const kept = fp ? shown.get(chatId) : undefined
    return kept?.open.get(fp!) ?? kept?.older.get(fp!)
  }
  // A review was drawn: its diffs are the open ones now, and those only the last draw had are older.
  const keepDrawn = (chatId: string, drawn: Map<string, Shown>) => {
    const was = shown.get(chatId)
    const older = new Map([...(was?.older ?? []), ...(was?.open ?? [])].filter(([fp]) => !drawn.has(fp)))
    shown.delete(chatId)
    shown.set(chatId, { open: drawn, older: newest(older, OLDER_MAX) })
    const idle = [...shown.keys()].slice(0, -OPEN_CHATS)
    for (const id of idle) shown.set(id, { open: newest(shown.get(id)!.open, OLDER_MAX), older: new Map() })
  }

  // A new file's diff takes a git process of its own: kept until the file's size or time changes, so a redraw of a
  // review with hundreds of new files starts none.
  const newFileDiffs = new Map<string, string>()
  const newFileDiff = async (run: Run, state: RepoState, file: FileChange, whitespace: boolean) => {
    const key = `${state.target.path}\n${file.path}\n${file.seen}\n${whitespace}`
    const text = newFileDiffs.get(key) ?? (await diffOf(run, state, 'uncommitted', file.path, whitespace))
    newFileDiffs.delete(key)
    if (text.length <= NEW_DIFF_CHARS) newFileDiffs.set(key, text)
    if (newFileDiffs.size > NEW_DIFFS_MAX) newFileDiffs.delete(newFileDiffs.keys().next().value!)
    return text
  }

  // Every listed file's diff of a worktree, by file key: its committed work from where it starts (kept, as commits
  // never change), and what isn't committed yet against HEAD, new files included.
  const worktreeDiffs = async (run: Run, state: RepoState, rows: FileRow[], whitespace: boolean) => {
    const { path } = state.target
    const flags = [...PLAIN_NAMES, 'diff', `-U${DIFF_CONTEXT}`, ...(whitespace ? ['-w'] : []), '--find-renames']
    try {
      const diffs = new Map<string, string>()
      if (rows.some((r) => r.group === 'committed') && state.forkPoint && state.head) {
        const id = `${path}\n${state.forkPoint}\n${state.head}\n${whitespace}`
        let read = committedDiffs.get(id)
        if (!read) {
          read = git(run, path, [...flags, state.forkPoint, state.head, '--']).then(splitDiff)
          read.catch(() => committedDiffs.get(id) === read && committedDiffs.delete(id))
          committedDiffs.set(id, read)
          if (committedDiffs.size > 32) committedDiffs.delete(committedDiffs.keys().next().value!)
        }
        for (const [file, text] of await read) diffs.set(fileKeyOf('committed', file), text)
      }
      if (rows.some((r) => r.group === 'uncommitted' && !r.file.untracked) && state.head)
        for (const [file, text] of splitDiff(await git(run, path, [...flags, 'HEAD', '--']))) diffs.set(fileKeyOf('uncommitted', file), text)
      await Promise.all(
        rows
          .filter((r) => r.file.untracked)
          .map(async (r) => {
            const text = await newFileDiff(run, state, r.file, whitespace).catch(() => undefined)
            if (text) diffs.set(r.key, text)
          }),
      )
      return diffs
    } catch (error) {
      return { error: errorText(error instanceof Error ? error.message : String(error), path) }
    }
  }

  // Files read once and changed since show only what's new, unless the user asked for the whole change again; a file
  // whose read version git dropped shows the whole change.
  const sinceRead = async (run: Run, repo: string, rows: FileRow[], diffs: Map<string, string>, open: Open, whitespace: boolean, now: (r: FileRow) => Promise<string | undefined>) => {
    const since = new Set<string>()
    const lost = new Set<string>()
    const gone = async (blob: string) => (await run('git', ['-C', repo, 'cat-file', '-e', `${blob}^{blob}`], { cwd: repo, timeoutMs: 30_000 }).catch(() => undefined))?.code !== 0
    await Promise.all(
      rows
        .filter((r) => r.readAt)
        .map(async (r) => {
          if (open.whole.has(r.key)) {
            if (await gone(r.readAt!)) lost.add(r.key)
            return
          }
          const to = await now(r)
          const text = to && (await blobDiff(run, repo, r.file.path, r.readAt!, to, whitespace).catch(() => undefined))
          if (!text) {
            if (await gone(r.readAt!)) lost.add(r.key)
            return
          }
          diffs.set(r.key, text)
          since.add(r.key)
        }),
    )
    return { since, lost }
  }

  const worktreeModel = async (host: ExtensionHost, chat: ChatDetail, ref: Extract<ItemRef, { kind: 'worktree' }>, open: Open): Promise<Model | ExtensionView> => {
    const state = await deps.readWorktree(host, chat, ref.path)
    if (!state) return { type: 'empty', title: 'This worktree is gone', text: 'It was removed since. The Git tab shows what’s there now.' }
    const { target } = state
    const whitespace = deps.hidesWhitespace(host, chat.id)
    // The first files of each group, and past them the one asked for and any with a comment waiting.
    const limit = FILES_MAX * (1 + open.pages)
    const wanted = new Set(commentsOn(waiting(host, chat.id), ref).map((c) => fileKeyOf(c.group, c.file)))
    if (open.goTo) wanted.add(open.goTo.file)
    const listed = (group: Group) => state[group].filter((f, i) => i < limit || wanted.has(fileKeyOf(group, f.path))).map((file) => ({ group, file }))
    const rows: FileRow[] = [...listed('uncommitted'), ...listed('committed')]
      .sort((a, b) => a.file.path.localeCompare(b.file.path) || (a.group === 'uncommitted' ? -1 : 1))
      .map(({ group, file }) => ({ key: fileKeyOf(group, file.path), group, file, read: !!file.viewed, ...(file.readAt && { readAt: file.readAt }), loose: group === 'uncommitted' && state.committed.length > 0 }))
    const own = state.forkPoint && state.head && state.committed.length ? await branchReads.reads(host.run, ref.path, state.forkPoint, state.head).catch(() => undefined) : undefined
    let diffs: Model['diffs']
    let since = new Set<string>()
    let lost = new Set<string>()
    if (open.view === 'changes') {
      diffs = await worktreeDiffs(host.run, state, rows, whitespace)
      if (!('error' in diffs)) {
        const d = diffs
        ;({ since, lost } = await sinceRead(host.run, ref.path, rows, d, open, whitespace, (r) =>
          r.group === 'uncommitted' ? keepBlob(host.run, ref.path, r.file.path) : tryGit(host.run, ref.path, ['rev-parse', `HEAD:${r.file.path}`]),
        ))
      }
    }
    const loose = new Set(state.uncommitted.map((f) => f.path)).size
    const base = (state.base ?? 'main').replace(/^(refs\/)?(remotes\/)?origin\//, '')
    const who = target.stands
      ? `A subagent’s worktree. ${target.stands === 'working' ? 'The subagent is still working, so this changes as it goes.' : target.stands === 'review' ? 'The subagent is done and waiting for you.' : 'The subagent is done; its work was kept for later.'}`
      : inPlace(target)
        ? 'Your own folder: the chat works right in it.'
        : 'This space’s own worktree.'
    const onGitHub = !state.remote
      ? 'Only on this computer (the repo has no remote).'
      : loose && !state.committed.length
        ? 'Nothing committed yet: only on this computer.'
        : !state.upstream || state.ahead
          ? `${loose ? 'Partly committed; ' : ''}not pushed: only on this computer.`
          : `Its commits are on GitHub${loose ? `; ${plural(loose, 'file')} not committed yet` : ''}.`
    const commitCount = (own?.commits.length ?? 0) + (own?.more ?? 0)
    const stopped = stoppedNotice(state.stopped, state.branch)
    return {
      ref,
      repo: ref.path,
      title: worktreeTitle(target, false),
      what: `${who} ${onGitHub}`,
      compared: target.stands
        ? `Compared with ${base}, where the subagent started. Committed and uncommitted changes show together.`
        : `Compared with ${base}. Committed and uncommitted changes show together.`,
      size: [worktreeSize(state), ...(commitCount ? [plural(commitCount, 'commit')] : [])].join(' · '),
      ...(state.branch && state.branch !== 'HEAD' && { branch: state.branch }),
      notices: [...(state.error ? [{ type: 'notice' as const, tone: 'error' as const, text: state.error }] : []), ...stopped],
      rows,
      more: state.uncommitted.length + state.committed.length - rows.length,
      diffs,
      since,
      lost,
      commits: own?.commits ?? [],
      moreCommits: own?.more ?? 0,
      onDisk: true,
      empty: `Nothing has changed since ${base}, committed or not.`,
    }
  }

  // How many branches sit below this one down to the default branch.
  const depthOf = (stacks: RepoStacks, b: Branch) => {
    let n = 0
    for (let at = b.parent ? stacks.byName.get(b.parent) : undefined; at && n < 10_000; at = at.parent ? stacks.byName.get(at.parent) : undefined) n++
    return n
  }

  const branchModel = async (host: ExtensionHost, chat: ChatDetail, ref: Extract<ItemRef, { kind: 'branch' }>, open: Open): Promise<Model | ExtensionView> => {
    const prs = deps.prsOf(host, ref.repo)
    const pr = prs?.get(ref.branch)
    let stacks: RepoStacks
    try {
      stacks = await deps.stacksOf(host, chat.id, ref.repo)
    } catch (error) {
      return { type: 'empty', title: 'Couldn’t read the branches', text: errorText(error instanceof Error ? error.message : String(error), ref.repo) }
    }
    const b = stacks.byName.get(ref.branch)
    if (!b) {
      return pr
        ? { type: 'empty', title: pr.title || `Pull request #${pr.number}`, text: `Its branch, ${ref.branch}, isn’t on this computer yet. Fetch in the Git tab, then open it again.` }
        : { type: 'empty', title: 'This branch is gone', text: `${ref.branch} was deleted or merged since. The Git tab shows what’s there now.` }
    }
    const whitespace = deps.hidesWhitespace(host, chat.id)
    const below = belowOf(stacks, b)
    const baseName = stacks.baseName ?? 'main'
    const parent = b.parent ? stacks.byName.get(b.parent) : undefined
    const parentPr = parent ? prs?.get(parent.name) : undefined
    const depth = depthOf(stacks, b)
    const what = pr
      ? `Pull request #${pr.number}, open on GitHub${b.local && b.ahead ? `, with ${plural(b.ahead, 'newer commit')} here not pushed yet` : ''}.${pr.checks === 'failing' ? ' Its checks are failing.' : ''}`
      : b.noRemote
        ? 'A branch only on this computer (the repo has no remote).'
        : b.pushed
          ? `A branch on GitHub with no pull request${b.ahead ? `, with ${plural(b.ahead, 'newer commit')} here not pushed yet` : ''}.`
          : 'A branch only on this computer, never pushed.'
    const own = pr ? 'this pull request’s' : 'this branch’s'
    const below_ = depth === 1 ? 'the one below it' : `the ${depth} below it`
    const compared = b.merged
      ? `Its work is already in ${baseName}.`
      : parent
        ? `Compared with ${parentPr ? `#${parentPr.number}` : `“${parent.subject || parent.name}”`}, the ${parentPr ? 'pull request' : 'branch'} below it in its stack. Only ${own} own changes show, not those of ${below_}.${b.restack === 'behind' ? ' It sits on an older version of that one.' : ''}`
        : `Compared with ${baseName}.`
    const reads = below ? await branchReads.reads(host.run, ref.repo, below, b.tip).catch((error: unknown) => ({ error: errorText(error instanceof Error ? error.message : String(error), ref.repo) })) : undefined
    const ok = reads && !('error' in reads) ? reads : undefined
    const storage = storageOf(host, chat.id)
    const ticks = storage ? loadJson(storage, BRANCH_READ_FILE) : {}
    let diffs: Model['diffs']
    let byPath: Map<string, string> | undefined
    if (ok && below) {
      // Read ticks go by the whole diff as git has it, whitespace and all, so a tick means the same with it hidden.
      byPath = await branchReads.diffs(host.run, ref.repo, below, b.tip).catch(() => undefined)
      if (open.view === 'changes') {
        const shownDiffs = whitespace ? await branchReads.diffs(host.run, ref.repo, below, b.tip, true).catch(() => undefined) : byPath
        diffs = shownDiffs ? new Map([...shownDiffs].map(([file, text]) => [fileKeyOf('committed', file), text])) : { error: 'Couldn’t read the changes.' }
      }
    }
    const rows: FileRow[] = (ok?.files ?? []).map((file) => {
      const tick = tickOf(ticks[branchTickKey(ref.repo, ref.branch, file.path)])
      const diff = byPath?.get(file.path)
      const read = !!tick && !!diff && tick.fp === diffFingerprint(diff)
      const generated = generatedKind(file.path)
      return { key: fileKeyOf('committed', file.path), group: 'committed', file: { ...file, ...(generated && { generated }) }, read, ...(!read && tick?.blob && { readAt: tick.blob }), loose: false }
    })
    let since = new Set<string>()
    let lost = new Set<string>()
    if (diffs && !('error' in diffs)) {
      ;({ since, lost } = await sinceRead(host.run, ref.repo, rows, diffs, open, whitespace, async (r) => {
        const diff = byPath?.get(r.file.path)
        return diff ? newBlobOf(diff) : undefined
      }))
    }
    const commits = (ok?.commits.length ?? 0) + (ok?.more ?? 0)
    const added = rows.reduce((n, r) => n + (r.file.added ?? 0), 0)
    const removed_ = rows.reduce((n, r) => n + (r.file.removed ?? 0), 0)
    return {
      ref,
      repo: ref.repo,
      title: pr?.title || b.subject || b.name,
      what,
      compared,
      size: ok ? [plural(rows.length, 'file'), `+${added} −${removed_}`, plural(commits, 'commit')].join(' · ') : '',
      branch: b.name,
      ...(pr?.url && { link: { text: `Open #${pr.number} on GitHub`, url: pr.url } }),
      notices: reads && 'error' in reads ? [{ type: 'notice', tone: 'error', text: `Couldn’t read the branch: ${reads.error}` }] : [],
      rows,
      more: 0,
      diffs,
      since,
      lost,
      commits: ok?.commits ?? [],
      moreCommits: ok?.more ?? 0,
      onDisk: false,
      empty: b.merged ? `Its work is already in ${baseName}.` : 'It changes no files yet.',
      tip: b.tip,
    }
  }

  const isOpen = (r: FileRow, open: Open) => open.folds.get(r.key) ?? (!r.read && !r.file.generated)

  // A file's section: its name, its marks, its Read tick, and its diff with the comments on it.
  const fileSection = (chatId: string, m: Model, open: Open, r: FileRow, comments: ReviewComment[], budget: { left: number }, drawing: Map<string, Shown>): ExtensionView => {
    const diffs = m.diffs && !('error' in m.diffs) ? m.diffs : undefined
    const text = diffs?.get(r.key)
    const lines = text ? text.split('\n').length : 0
    const opened = isOpen(r, open)
    const forced = open.folds.get(r.key) === true || open.goTo?.file === r.key
    const drawn = text !== undefined && (budget.left > 0 || forced)
    if (drawn) budget.left -= lines
    const mine = comments.filter((c) => c.group === r.group && c.file === r.file.path && !c.commit)
    let children: ExtensionView[]
    if (text === undefined) children = [{ type: 'empty', text: r.file.binary ? 'A binary file: no lines to show.' : r.file.whitespace ? 'Only whitespace changed, and whitespace changes are hidden.' : 'No lines to show.' }]
    else if (!drawn) children = [{ type: 'text', text: 'Opens when you unfold it.', tone: 'faint', small: true }]
    else if (!text.includes('\n@@')) children = [{ type: 'empty', text: r.file.binary ? 'A binary file: no lines to show.' : 'Only its name or mode changed.' }]
    else {
      const fp = remember(drawing, { ref: m.ref, group: r.group, file: r.file.path, text, ...(m.tip && { tip: m.tip }) })
      // A file link to this file, at its line.
      const link = m.ref.kind === 'worktree' ? linked.get(chatId) : undefined
      const sinceLine: ExtensionView[] =
        r.readAt && !m.lost.has(r.key)
          ? [
              {
                type: 'row',
                justify: 'between',
                children: [
                  { type: 'text', text: m.since.has(r.key) ? 'Showing only what changed since you read it.' : 'Showing the whole change. It changed since you read it.', tone: 'accent', small: true },
                  { type: 'button', label: m.since.has(r.key) ? 'Show whole change' : 'Show only what’s new', variant: 'ghost', action: { name: 'whole', value: r.key } },
                ],
              },
            ]
          : []
      children = [
        ...sinceLine,
        {
          type: 'diff',
          key: `${fp}`,
          text,
          comments: viewComments(diffRows(text), mine),
          comment: `comment@${fp}`,
          remove: 'uncomment',
          maxLines: DIFF_MAX_LINES,
          viewed: `viewed@${fp}`,
          ...(link?.line && link.path === m.repo && link.file === r.file.path && r.group === 'uncommitted' && { goTo: { key: link.key, line: link.line } }),
          ...(m.onDisk && existsSync(join(m.repo, r.file.path)) && { open: `edit@${fp}` }),
        },
      ]
    }
    const badges: NonNullable<ExtensionListItem['badges']> = [
      { text: countsOf(r.file), tone: 'faint' },
      ...(r.file.conflict ? [{ text: 'conflict', tone: 'error' as const }] : []),
      ...(r.loose ? [{ text: 'not committed', tone: 'muted' as const }] : r.group === 'committed' && m.rows.some((x) => x.loose && x.file.path === r.file.path) ? [{ text: 'committed', tone: 'muted' as const }] : []),
      ...(r.file.generated ? [{ text: r.file.generated, tone: 'faint' as const }] : []),
      ...(mine.length ? [{ text: plural(mine.length, 'comment'), tone: 'accent' as const }] : []),
      ...(r.readAt ? [{ text: 'changed since you read it', tone: 'accent' as const }] : []),
    ]
    return {
      type: 'section',
      title: fileLabel(r.file),
      key: r.key,
      open: opened && (drawn || forced || text === undefined),
      fold: 'fold',
      ...(open.goTo?.file === r.key && { goTo: open.goTo.key }),
      badges,
      buttons: [{ type: 'button', label: r.read ? 'Read' : 'Mark as read', icon: 'check', pressed: r.read, action: { name: 'viewed', value: r.key }, hint: r.read ? 'Click to mark it unread' : 'Folds it away. If it changes later, only what’s new shows' }],
      children,
    }
  }

  // Comments no diff here can show (the file went back, its commit was amended away, or its lines are hidden): listed,
  // so the count beside the files never counts something the user can't see.
  const orphans = (m: Model, comments: Waiting[]): ExtensionView[] => {
    const files = new Set(m.rows.map((r) => r.key))
    const commits = new Set(m.commits.map((c) => c.sha))
    const diffs = m.diffs && !('error' in m.diffs) ? m.diffs : undefined
    const drawn = (key: string) => files.has(key) && (!diffs || !!diffs.get(key)?.includes('\n@@'))
    const lost = comments.filter((c) => (c.commit ? !commits.has(c.commit) : !drawn(fileKeyOf(c.group, c.file))))
    if (!lost.length) return []
    return [
      { type: 'text', text: `${plural(lost.length, 'comment')} on lines no longer in these changes. They still go with the rest.`, tone: 'muted', small: true },
      {
        type: 'list',
        label: 'Comments on lines no longer shown',
        items: lost.map(commentItem),
      },
    ]
  }

  // What the review of a worktree or branch that's gone says, with the comments still waiting on it.
  const goneView = (host: ExtensionHost, chatId: string, says: ExtensionView, ref: ItemRef): ExtensionView => {
    const all = waiting(host, chatId)
    const here = commentsOn(all, ref)
    const undo = undoNotice(host, chatId)
    if (!here.length) return undo.length ? { type: 'stack', gap: 'normal', children: [...undo, says] } : says
    return {
      type: 'stack',
      gap: 'normal',
      children: [
        says,
        ...undo,
        { type: 'heading', text: `${plural(here.length, 'comment')} written here, still waiting` },
        { type: 'list', label: 'Comments written here', items: here.map(commentItem) },
        { type: 'row', justify: 'start', children: [{ type: 'button', label: `Send ${plural(all.length, 'comment')}`, variant: 'primary', action: { name: 'send' }, hint: 'In one message to the space’s agent' }] },
      ],
    }
  }

  const commitsBody = async (host: ExtensionHost, chatId: string, m: Model, open: Open, comments: ReviewComment[], drawing: Map<string, Shown>): Promise<ExtensionView[]> => {
    if (!m.commits.length) return [{ type: 'empty', text: 'No commits of its own yet.' }]
    const sha = m.commits.find((c) => c.sha === open.commit)?.sha ?? m.commits[0]!.sha
    const whitespace = deps.hidesWhitespace(host, chatId)
    const diff = await branchReads.commit(host.run, m.repo, sha, whitespace).catch((error: unknown) => ({ error: errorText(error instanceof Error ? error.message : String(error), m.repo) }))
    const files: ExtensionView[] =
      typeof diff !== 'string'
        ? [{ type: 'text', text: `Couldn’t read the commit: ${diff.error}`, tone: 'error', small: true }]
        : !diff.trim()
          ? [{ type: 'empty', text: 'This commit changes no lines.' }]
          : [...splitDiff(diff)].map(([path, text]): ExtensionView => {
              const mine = comments.filter((c) => c.commit === sha && c.file === path)
              const fp = remember(drawing, { ref: m.ref, group: 'committed', file: path, text, commit: sha, ...(m.tip && { tip: m.tip }) })
              return {
                type: 'section',
                title: path,
                key: `${sha}:${path}`,
                ...(mine.length && { badges: [{ text: plural(mine.length, 'comment'), tone: 'accent' as const }] }),
                children: [
                  text.includes('\n@@')
                    ? { type: 'diff', key: fp, text, maxLines: DIFF_MAX_LINES, comments: viewComments(diffRows(text), mine), comment: `comment@${fp}`, remove: 'uncomment' }
                    : { type: 'empty', text: 'Only its name, mode or binary content changed.' },
                ],
              }
            })
    return [
      { type: 'text', text: 'The same changes, one commit at a time, newest first.', tone: 'muted', small: true },
      {
        type: 'list',
        label: 'Commits',
        items: m.commits.map((c) => ({ key: c.sha, label: c.subject || c.sha, wrap: true, detail: c.sha, selected: c.sha === sha, action: { name: 'commit', value: c.sha } })),
      },
      ...(m.moreCommits ? [{ type: 'text' as const, text: `and ${plural(m.moreCommits, 'older commit')}`, tone: 'muted' as const, small: true }] : []),
      ...files,
    ]
  }

  // The always-visible part of the review, beside the diffs: the comments waiting and Send, then the files.
  const sideOf = (host: ExtensionHost, chatId: string, m: Model, all: ReviewComment[], here: ReviewComment[]): ExtensionView => {
    const n = all.length
    const space = spaceOf(host, chatId)
    const sent = space ? sentAt.get(space) : undefined
    const read = m.rows.filter((r) => r.read).length
    const elsewhere = n - here.length
    const send = `Send gives ${n === 1 ? 'it' : 'them all'} to the agent${n === 1 ? '.' : ' in one message.'}`
    const where = !elsewhere ? '' : n === 1 ? 'It’s on other changes. ' : `${here.length} here and ${elsewhere} on other changes. `
    const comments: ExtensionView[] = n
      ? [
          { type: 'heading', text: `${plural(n, 'comment')} waiting` },
          {
            type: 'text',
            text: `${where}${send}`,
            tone: 'muted',
            small: true,
          },
          { type: 'row', justify: 'start', children: [{ type: 'button', label: `Send ${plural(n, 'comment')}`, variant: 'primary', action: { name: 'send' } }] },
        ]
      : [
          { type: 'heading', text: 'Files' },
          ...(sent
            ? [{ type: 'notice' as const, tone: 'info' as const, text: `Sent ${plural(sent.count, 'comment')} to the agent ${ago(sent.at, deps.now())}. Its reply is in the chat.` }]
            : [{ type: 'text' as const, text: 'To comment, click a line in a diff (Shift-click a second line for a range), type, and save.', tone: 'muted' as const, small: true }]),
        ]
    const menu: ExtensionView = {
      type: 'menu',
      label: 'More for this review',
      items: [
        { label: 'Next unread file', keys: 'Alt+J', action: { name: 'next-unread' }, ...(!m.rows.some((r) => !r.read && !r.file.generated) && { disabled: true, hint: 'Every file is read' }) },
        { label: 'Previous file', keys: 'Alt+K', action: { name: 'previous-file' }, ...(m.rows.length < 2 && { disabled: true }) },
        { type: 'divider' },
        { label: 'Hide whitespace-only changes', checked: deps.hidesWhitespace(host, chatId), action: { name: 'whitespace', value: !deps.hidesWhitespace(host, chatId) }, hint: 'Like git diff -w, for this space' },
        { label: 'Read git again', action: { name: 'refresh' }, hint: 'Only this computer’s git; Fetch in the Git tab asks GitHub' },
      ],
    }
    // A file changed in commits and since has two rows: each says which it is.
    const twice = new Set(m.rows.filter((r) => r.loose).map((r) => r.file.path))
    const files: ExtensionListItem[] = m.rows.map((r) => {
      const c = here.filter((x) => x.group === r.group && x.file === r.file.path && !x.commit).length
      return {
        key: r.key,
        label: r.file.path,
        path: true,
        detail: countsOf(r.file),
        ...(r.file.from && { description: `Renamed from ${r.file.from}` }),
        badges: [
          ...(r.loose ? [{ text: 'not committed', tone: 'muted' as const }] : twice.has(r.file.path) && r.group === 'committed' ? [{ text: 'committed', tone: 'muted' as const }] : []),
          ...(r.read ? [{ text: 'read', tone: 'faint' as const }] : []), ...(r.readAt ? [{ text: 'changed since read', tone: 'accent' as const }] : []), ...(c ? [{ text: plural(c, 'comment'), tone: 'accent' as const }] : [])],
        action: { name: 'goto', value: r.key },
      }
    })
    return {
      type: 'stack',
      gap: 'normal',
      children: [
        ...undoNotice(host, chatId),
        ...comments,
        { type: 'row', justify: 'between', children: [{ type: 'text', text: m.rows.length ? `${plural(m.rows.length + m.more, 'file')} · ${read} read` : 'No files changed', tone: 'muted', small: true }, menu] },
        ...(files.length ? [{ type: 'list' as const, label: 'Files changed', items: files }] : []),
        ...(m.more
          ? [{ type: 'row' as const, justify: 'start' as const, children: [{ type: 'button' as const, label: `Show ${Math.min(FILES_MAX, m.more)} more of ${m.more}`, variant: 'ghost' as const, action: { name: 'more-files' } }] }]
          : []),
      ],
    }
  }

  const render = async (host: ExtensionHost, chat: ChatDetail): Promise<ExtensionView> => {
    const open = opened.get(chat.id)
    if (!open) return { type: 'empty', title: 'Nothing open', text: 'Pick a pull request, worktree or branch in the Git tab to look at its changes here.' }
    // The space's own folder, checked out into a worktree by its first message since: follow it there.
    if (open.ref.kind === 'worktree') {
      const path = open.ref.path
      const targets = deps.targets(host, chat.id)
      const moved = !targets.some((t) => t.path === path) && targets.find((t) => t.folder === path && t.checkout)
      if (moved) open.ref = { kind: 'worktree', path: moved.path }
    } else {
      // A branch is read from the space's own copy of its repo, wherever that is now.
      const space = host.space(chat.id)
      const repo = space && repoNow(open.ref.repo, deps.targets(host, chat.id), space)
      if (repo) open.ref = { ...open.ref, repo: repo.path }
    }
    const model = open.ref.kind === 'worktree' ? await worktreeModel(host, chat, open.ref, open) : await branchModel(host, chat, open.ref, open)
    if (!('ref' in model)) return goneView(host, chat.id, model, open.ref)
    const m = model
    lastRows.set(chat.id, m.rows)
    const all = waiting(host, chat.id)
    const here = commentsOn(all, m.ref)
    const link = linked.get(chat.id)
    if (link && m.ref.kind === 'worktree' && link.path === m.repo && !m.rows.some((r) => r.file.path === link.file)) {
      return { type: 'split', open: true, side: sideOf(host, chat.id, m, all, here), main: unchangedFileView(link, m.title) }
    }
    const head: ExtensionView[] = [
      { type: 'heading', text: m.title },
      { type: 'text', text: m.what },
      { type: 'text', text: m.compared, tone: 'muted', small: true },
      ...(m.size ? [{ type: 'text' as const, text: m.size, tone: 'muted' as const, small: true }] : []),
      ...(m.branch || m.link
        ? [{ type: 'row' as const, justify: 'between' as const, children: [...(m.branch ? [{ type: 'text' as const, text: m.branch, mono: true, small: true, copy: true }] : []), ...(m.link ? [{ type: 'link' as const, ...m.link }] : [])] }]
        : []),
      ...m.notices,
    ]
    const commits = m.commits.length + m.moreCommits
    const tabs: ExtensionView[] = commits
      ? [{ type: 'segmented', label: 'Show', value: open.view, action: 'view', options: [{ value: 'changes', label: `All changes · ${plural(m.rows.length + m.more, 'file')}` }, { value: 'commits', label: `By commit · ${commits}` }] }]
      : []
    let body: ExtensionView[]
    const drawing = new Map<string, Shown>()
    if (open.view === 'commits' && commits) body = await commitsBody(host, chat.id, m, open, here, drawing)
    else if (m.diffs && 'error' in m.diffs) body = [{ type: 'text', text: `Couldn’t read the changes: ${m.diffs.error}`, tone: 'error', small: true }]
    else if (!m.rows.length) body = [{ type: 'empty', text: m.empty }]
    else {
      const anyOpen = m.rows.some((r) => isOpen(r, open))
      const budget = { left: LINE_BUDGET }
      body = [
        {
          type: 'row',
          justify: 'between',
          children: [
            { type: 'text', text: `${m.rows.filter((r) => r.read).length} of ${plural(m.rows.length + m.more, 'file')} read`, tone: 'muted', small: true },
            { type: 'button', label: anyOpen ? 'Collapse all' : 'Expand all', icon: anyOpen ? 'collapse' : 'expand', variant: 'ghost', action: { name: 'fold-all', value: anyOpen } },
          ],
        },
        ...m.rows.map((r) => fileSection(chat.id, m, open, r, here, budget, drawing)),
      ]
    }
    keepDrawn(chat.id, drawing)
    return { type: 'split', open: true, side: sideOf(host, chat.id, m, all, here), main: { type: 'stack', gap: 'normal', children: [...head, ...tabs, ...orphans(m, here), ...body] } }
  }

  // Opens an item, on its changes, scrolled to a file if given.
  const openItem = (chatId: string, ref: ItemRef, file?: string) => {
    const was = opened.get(chatId)
    const same = sameRef(was?.ref, ref)
    const next: Open = same && was ? { ...was, view: file ? 'changes' : was.view } : { ref, view: 'changes', folds: new Map(), whole: new Set(), pages: 0 }
    linked.delete(chatId)
    if (file) {
      next.goTo = { file, key: `${file}\n${++goTos}` }
      next.folds.set(file, true)
    } else next.goTo = undefined
    opened.set(chatId, next)
  }

  // Sends every waiting comment of the space to its agent in one message, as the composer's Option+Enter does (queued
  // behind a running turn). A subagent's worktree's comments go to the lead too, naming whose worktree it is.
  const sendAll = (host: ExtensionHost, chatId: string) => {
    const space = host.space(chatId)
    const storage = storageOf(host, chatId)
    if (!space || !storage) return
    const sending = waiting(host, chatId)
    if (!sending.length) return
    const ids = new Set(sending.map((c) => c.id))
    const saved = loadComments(storage)
    const workers = space.workerCheckouts ?? []
    const targets: ReviewTarget[] = deps.targets(host, chatId).map((t) => {
      const worker = workers.find((w) => w.path === t.path)
      return { path: t.path, repo: basename(t.folder), ...(t.checkout?.branch && !worker && { branch: t.checkout.branch }), ...(worker && { worker: worker.name, branch: worker.branch }) }
    })
    host.send(space.id, reviewMessage(sending, targets))
    storage.append(SENT_FILE, `${JSON.stringify({ at: host.now().toISOString(), comments: saved.filter((c) => ids.has(c.id)) })}\n`)
    saveComments(storage, saved.filter((c) => !ids.has(c.id)))
    deleted.delete(space.id)
    sentAt.set(space.id, { count: sending.length, at: deps.now() })
    deps.redrawSpace(host, chatId)
  }

  // A file's Read tick, on or off.
  const toggleRead = async (host: ExtensionHost, chat: ChatDetail, ref: ItemRef, key: string) => {
    const storage = storageOf(host, chat.id)
    const at = key.indexOf(':')
    const group = key.slice(0, at) as Group
    const file = key.slice(at + 1)
    if (!storage || (group !== 'uncommitted' && group !== 'committed')) return
    if (ref.kind === 'worktree') {
      const viewed = loadViewed(storage)
      const id = viewKey(ref.path, group, file)
      if (viewed[id] !== undefined) delete viewed[id]
      // Uncommitted, the file is kept as read (a local blob), so a later change can be shown on its own.
      else viewed[id] = (group === 'uncommitted' ? await keepBlob(host.run, ref.path, file) : undefined) ?? (await fingerprints(host.run, ref.path, group, [file])).get(file) ?? 'gone'
      saveViewed(storage, viewed)
      const readAt = loadReadAt(storage)
      if (readAt[id] !== undefined) {
        delete readAt[id]
        saveReadAt(storage, readAt)
      }
    } else {
      const stacks = await deps.stacksOf(host, chat.id, ref.repo)
      const b = stacks.byName.get(ref.branch)
      const below = b && belowOf(stacks, b)
      if (!b || !below) return
      const diff = (await branchReads.diffs(host.run, ref.repo, below, b.tip)).get(file)
      if (diff === undefined) return
      const ticks = loadJson(storage, BRANCH_READ_FILE)
      const id = branchTickKey(ref.repo, ref.branch, file)
      const fp = diffFingerprint(diff)
      if (tickOf(ticks[id])?.fp === fp) delete ticks[id]
      else {
        const blob = newBlobOf(diff)
        ticks[id] = blob ? `${fp} ${blob}` : fp
      }
      saveJson(storage, BRANCH_READ_FILE, ticks)
    }
    const open = opened.get(chat.id)
    if (open && sameRef(open.ref, ref)) {
      open.whole.delete(key)
      // Ticked, it folds away; unticked, it opens again: the user's own fold for it gives way.
      open.folds.delete(key)
      if (open.goTo?.file === key) open.goTo = undefined
    }
  }

  const onAction = async (action: ExtensionAction, chat: ChatDetail, host: ExtensionHost) => {
    const at = action.name.indexOf('@')
    const name = at < 0 ? action.name : action.name.slice(0, at)
    const fp = at < 0 ? undefined : action.name.slice(at + 1)
    const open = opened.get(chat.id)
    const redraw = () => deps.redraw(host, chat.id)
    if (name === 'open') {
      const ref = refOf(action.value)
      if (ref) openItem(chat.id, ref)
      return
    }
    if (name === 'send') return sendAll(host, chat.id)
    const storage = storageOf(host, chat.id)
    if (name === 'comment') {
      const value = (action.value ?? {}) as { id?: unknown; start?: unknown; end?: unknown; text?: unknown }
      const text = typeof value.text === 'string' ? value.text.trim() : ''
      if (!text || !storage) return
      const comments = loadComments(storage)
      if (typeof value.id === 'string') {
        // An edit, or Undo putting a deleted one back where it was.
        const found = comments.find((c) => c.id === value.id)
        const gone = removed.get(value.id)
        if (found) found.text = text
        else if (gone) {
          comments.splice(Math.min(gone.index, comments.length), 0, { ...gone.comment, text })
          removed.delete(value.id)
        } else return
      } else {
        // On the very diff the user saw: its lines by their numbers in the files, with the lines quoted.
        const s = shownAs(chat.id, fp)
        if (!s) throw new Error('That diff isn’t open any more. Your comment wasn’t saved; open the file again and write it there.')
        const lines = anchorOf(diffRows(s.text), Number(value.start), Number(value.end))
        if (!lines) throw new Error('Those lines can’t take a comment')
        const path = s.ref.kind === 'worktree' ? s.ref.path : s.ref.repo
        const target = deps.targets(host, chat.id).find((t) => t.path === path)
        comments.push({
          id: commentIdAt(host.now()),
          path,
          group: s.group,
          file: s.file,
          ...lines,
          text,
          at: host.now().toISOString(),
          ...(s.ref.kind === 'branch' && { branch: s.ref.branch, ...(s.tip && { tip: s.tip }) }),
          ...(s.commit && { commit: s.commit }),
          ...(target && target.folder !== path && { folder: target.folder }),
          ...(target?.label && { worker: target.label }),
        })
      }
      saveComments(storage, comments)
      const space = spaceOf(host, chat.id)
      if (space) sentAt.delete(space)
      if (space) deleted.delete(space)
      deps.redrawSpace(host, chat.id)
      return
    }
    if (name === 'uncomment' || name === DELETE_LISTED) {
      if (!storage) return
      const comments = loadComments(storage)
      const index = comments.findIndex((c) => c.id === action.value)
      if (index < 0) return
      removed.set(comments[index]!.id, { comment: comments[index]!, index })
      if (removed.size > 20) removed.delete(removed.keys().next().value!)
      saveComments(storage, comments.filter((_, i) => i !== index))
      const space = spaceOf(host, chat.id)
      if (space && name === DELETE_LISTED) deleted.set(space, comments[index]!.id)
      else if (space) deleted.delete(space)
      deps.redrawSpace(host, chat.id)
      return
    }
    if (name === 'viewed') {
      // The section's tick (the file's key as value) or V in a diff (the diff's fingerprint in the name).
      const s = shownAs(chat.id, fp)
      const ref = s?.ref ?? open?.ref
      const key = s ? fileKeyOf(s.group, s.file) : typeof action.value === 'string' ? action.value : undefined
      if (!ref || !key || s?.commit) return
      await toggleRead(host, chat, ref, key)
      deps.redrawSpace(host, chat.id)
      return
    }
    if (name === 'edit') {
      const s = shownAs(chat.id, fp)
      const v = (action.value ?? {}) as { line?: unknown; path?: unknown; file?: unknown }
      const line = Number(v.line)
      const where = s && s.ref.kind === 'worktree' ? join(s.ref.path, s.file) : typeof v.path === 'string' && typeof v.file === 'string' ? join(v.path, v.file) : undefined
      if (where) await host.openInEditor(chat.id, where, Number.isInteger(line) && line > 0 ? line : undefined)
      return
    }
    if (name === 'whitespace') {
      host.setSpaceValue(chat.id, 'hideWhitespace', action.value === true)
      host.refresh(chat.id)
      return
    }
    if (name === 'refresh') {
      deps.forget(host, chat.id)
      host.refresh(chat.id)
      return
    }
    if (!open) return
    if (name === 'view' && (action.value === 'changes' || action.value === 'commits')) {
      open.view = action.value
      open.goTo = undefined
      return redraw()
    }
    if (name === 'commit' && typeof action.value === 'string') {
      open.commit = action.value
      return redraw()
    }
    if (name === 'more-files') {
      open.pages++
      return redraw()
    }
    if (name === 'fold') {
      const { key, open: unfolded } = (action.value ?? {}) as { key?: unknown; open?: unknown }
      if (typeof key !== 'string' || typeof unfolded !== 'boolean') return
      open.folds.set(key, unfolded)
      // A file folded in place needs no redraw; one opened past the budget needs its diff.
      if (unfolded) redraw()
      return
    }
    if (name === 'fold-all' && typeof action.value === 'boolean') {
      open.folds = new Map((lastRows.get(chat.id) ?? []).map((r) => [r.key, !action.value]))
      open.goTo = undefined
      return redraw()
    }
    if (name === 'goto' && typeof action.value === 'string') {
      open.view = 'changes'
      open.goTo = { file: action.value, key: `${action.value}\n${++goTos}` }
      open.folds.set(action.value, true)
      linked.delete(chat.id)
      return redraw()
    }
    if (name === 'whole' && typeof action.value === 'string') {
      if (open.whole.has(action.value)) open.whole.delete(action.value)
      else open.whole.add(action.value)
      return redraw()
    }
    if (name === 'next-unread' || name === 'previous-file') {
      const rows = lastRows.get(chat.id) ?? []
      const keys = rows.map((r) => r.key)
      const now = open.goTo ? keys.indexOf(open.goTo.file) : -1
      const order = name === 'next-unread' ? [...rows.slice(now + 1), ...rows.slice(0, now + 1)].filter((r) => !r.read && !r.file.generated) : now > 0 ? [rows[now - 1]!] : rows.length ? [rows.at(-1)!] : []
      const to = order[0]
      if (!to) return
      open.view = 'changes'
      open.goTo = { file: to.key, key: `${to.key}\n${++goTos}` }
      open.folds.set(to.key, true)
      return redraw()
    }
  }

  // The files the review last listed, per chat, for moving through them by keys.
  const lastRows = new Map<string, FileRow[]>()

  return {
    render,
    onAction,
    sendAll,
    waiting,
    undoNotice,
    sentOf: (host: ExtensionHost, chatId: string) => {
      const space = spaceOf(host, chatId)
      return space ? sentAt.get(space) : undefined
    },
    // A file link: its worktree's review, on its diff if it changed, else the file as it is.
    openLink: (chatId: string, at: { path: string; file: string }, group: Group | undefined, line?: number) => {
      openItem(chatId, { kind: 'worktree', path: at.path }, group ? fileKeyOf(group, at.file) : undefined)
      linked.set(chatId, { ...at, ...(line && { line }), key: `link-${++links}` })
    },
    openRef: (chatId: string) => opened.get(chatId)?.ref,
    forgetChat: (chatId: string) => {
      opened.delete(chatId)
      shown.delete(chatId)
      linked.delete(chatId)
      lastRows.delete(chatId)
    },
  }
}
