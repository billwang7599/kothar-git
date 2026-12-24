// A merge, rebase, cherry-pick or revert that stopped part way (on a conflict, or waiting to be committed). Without
// this, a stopped merge reads as ordinary uncommitted files with Stage buttons, and nothing says a merge is under way,
// or which files conflict. Only local git, read from the git folder; nothing runs in the background.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ExtensionView } from '@kothar/extension-api'
import { gitDirsOf } from './rare-reads.ts'
import { git, type Run } from './repo-state.ts'

// unmerged: files git lists as unmerged with no operation it can abort or continue (a `git stash pop` that conflicted,
// or a merge-file by hand): the files are marked.
export type StoppedKind = 'merge' | 'rebase' | 'cherry-pick' | 'revert' | 'unmerged'
export type Stopped = { kind: StoppedKind; theirs?: string; conflicts: string[] }

const read = (file: string) => {
  try {
    return readFileSync(file, 'utf8').trim()
  } catch {
    return undefined
  }
}
const short = (sha: string | undefined) => (sha && /^[0-9a-f]{40,64}$/.test(sha) ? sha.slice(0, 7) : sha)

// What stopped, from the git folder's own marker files, and which files git still lists as unmerged. unmerged: those
// files when a git status just listed them, so git isn't asked again.
export async function stoppedOf(run: Run, path: string, unmerged?: string[]): Promise<Stopped | undefined> {
  const dirs = gitDirsOf(path)
  if (!dirs) return undefined
  const { own } = dirs
  let kind: StoppedKind | undefined
  let theirs: string | undefined
  if (existsSync(join(own, 'rebase-merge')) || existsSync(join(own, 'rebase-apply'))) {
    kind = 'rebase'
    const onto = read(join(own, 'rebase-merge', 'onto')) ?? read(join(own, 'rebase-apply', 'onto'))
    theirs = short(onto)
  } else if (existsSync(join(own, 'MERGE_HEAD'))) {
    kind = 'merge'
    // "Merge branch 'feature'" or "Merge branch 'feature' of …": the name the user merged, else its commit.
    theirs = read(join(own, 'MERGE_MSG'))?.match(/^Merge (?:remote-tracking )?branch '([^']+)'/)?.[1] ?? short(read(join(own, 'MERGE_HEAD'))?.split('\n')[0])
  } else if (existsSync(join(own, 'CHERRY_PICK_HEAD'))) {
    kind = 'cherry-pick'
    theirs = short(read(join(own, 'CHERRY_PICK_HEAD')))
  } else if (existsSync(join(own, 'REVERT_HEAD'))) {
    kind = 'revert'
    theirs = short(read(join(own, 'REVERT_HEAD')))
  }
  const conflicts = unmerged ? [...new Set(unmerged)] : await unmergedOf(run, path)
  if (!kind) return conflicts.length ? { kind: 'unmerged', conflicts } : undefined
  return { kind, ...(theirs && { theirs }), conflicts }
}

// The files git lists as unmerged, whatever left them so: read from the index alone (no file on disk is looked at).
export async function unmergedOf(run: Run, path: string): Promise<string[]> {
  const out = await git(run, path, ['-c', 'core.quotePath=false', 'ls-files', '--unmerged', '-z']).catch(() => '')
  return [...new Set(out.split('\0').flatMap((entry) => (entry.includes('\t') ? [entry.slice(entry.indexOf('\t') + 1)] : [])))]
}

// Whether a file on disk still has git's conflict markers: a <<<<<<< line with its >>>>>>> after it.
export function hasMarkers(path: string, file: string): boolean {
  let text: string
  try {
    text = readFileSync(join(path, file), 'utf8')
  } catch {
    return false
  }
  const start = text.search(/^<{7}( |$)/m)
  return start >= 0 && /^>{7}( |$)/m.test(text.slice(start))
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`

const WHAT: Record<StoppedKind, (theirs: string | undefined, branch: string | undefined) => string> = {
  merge: (theirs, branch) => `Merging ${theirs ?? 'a branch'}${branch ? ` into ${branch}` : ''}`,
  rebase: (theirs, branch) => `Rebasing ${branch ?? 'this branch'}${theirs ? ` onto ${theirs}` : ''}`,
  'cherry-pick': (theirs) => `Cherry-picking ${theirs ?? 'a commit'}`,
  revert: (theirs) => `Reverting ${theirs ?? 'a commit'}`,
  unmerged: () => 'Files',
}
// The notice at the top of the review: what stopped and on what, as a fact. The Git tab has no buttons for it: the user
// asks the agent in the chat to finish or undo it. Once no file conflicts, it says what's left.
export function stoppedNotice(s: Stopped | undefined, branch: string | undefined): ExtensionView[] {
  if (!s) return []
  const n = s.conflicts.length
  const ask = 'Ask the agent in the chat to finish or undo it.'
  if (s.kind === 'unmerged') return n ? [{ type: 'notice', tone: 'warning', text: `${plural(n, 'file')} ${n === 1 ? 'has' : 'have'} conflicts. ${ask}` }] : []
  const what = WHAT[s.kind](s.theirs, branch && branch !== 'HEAD' ? branch : undefined)
  const text = n ? `${what} stopped on ${plural(n, 'conflict')}.` : `${what}: conflicts resolved, not finished yet.`
  return [{ type: 'notice', tone: n ? 'warning' : 'info', text: `${text} ${ask}` }]
}
