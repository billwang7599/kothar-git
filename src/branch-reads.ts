// What the stack pop-out reads about one branch, only when it's opened there: its commits, its files, its whole diff
// split by file, one commit's diff and whether it clashes with the branch below, each counted from the branch below it
// (or the default branch). A branch's tip is a commit, which never
// changes, so what's read for a tip is kept: picking a branch again reads nothing.
import type { ExtensionHost } from '@kothar/extension-api'
import { PLAIN_NAMES } from './less-noise.ts'
import { parseNumstat, type FileChange } from './numstat.ts'
import type { Branch, RepoStacks } from './stacks.ts'

type Run = ExtensionHost['run']
const GIT_TIMEOUT_MS = 30_000
// A branch lists at most this many commits; the pop-out says how many more.
export const COMMITS_MAX = 50
// Lines of context around each change, as the Git pop-out's diffs have.
const CONTEXT = 25
// Branches whose reads are kept; the oldest go past this.
const KEPT = 64

// body: the commit message past its subject line, trimmed ('' when there's none).
export type Commit = { sha: string; subject: string; body?: string }
export type BranchReads = { commits: Commit[]; more: number; files: FileChange[] }
// A branch's whole diff, each file's part by its path (a rename's by its new one).
export type BranchDiffs = Map<string, string>

async function git(run: Run, cwd: string, args: string[]) {
  const result = await run('git', ['-C', cwd, ...args], { cwd, timeoutMs: GIT_TIMEOUT_MS })
  if (result.code !== 0) throw new Error(result.stderr.trim().replace(/^fatal: /, '') || `git ${args[0]} failed`)
  return result.stdout
}

// What a branch is counted from: the tip of the branch below it, else the default branch (origin's when there is one).
export function belowOf(stacks: RepoStacks, branch: Branch): string | undefined {
  // A branch on an older version of its parent is counted from that version, so the parent's old commits aren't its own.
  if (branch.from) return branch.from
  const parent = branch.parent ? stacks.byName.get(branch.parent) : undefined
  return parent?.tip ?? stacks.base
}

// git log --format=%h%x00%s: one commit a line; or, with LOG_FORMAT, each commit's record ends in \x1e and carries
// its body too.
export const LOG_FORMAT = '%h%x00%s%x00%b%x1e'
export function parseCommits(out: string): Commit[] {
  const records = out.includes('\x1e') ? out.split('\x1e') : out.split('\n')
  return records
    .map((r) => r.replace(/^\n+/, ''))
    .filter(Boolean)
    .map((record) => {
      const [sha = '', subject = '', ...body] = record.split('\0')
      const text = body.join('\0').trim()
      return { sha, subject, ...(out.includes('\x1e') && { body: text }) }
    })
}

// A branch's summary in its own words: the first paragraph of each commit's body, newest first, once each. Empty when
// its commits say no more than their subjects.
const SUMMARY_MAX = 600
export function summaryOf(commits: Commit[]): string {
  const paragraphs = [...new Set(commits.map((c) => (c.body ?? '').split(/\n\s*\n/)[0]!.replace(/\s*\n\s*/g, ' ').trim()).filter(Boolean))]
  const text = paragraphs.join('\n\n')
  return text.length > SUMMARY_MAX ? `${text.slice(0, text.lastIndexOf(' ', SUMMARY_MAX)).trimEnd()}…` : text
}

// The path a file's part of a diff is about: its new name, or its old one when it was deleted.
// Read with core.quotePath off, git quotes only names with a quote, backslash or control character in them, as C does.
const ESCAPES: Record<string, string> = { a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r' }
const unquote = (path: string) =>
  path.startsWith('"') ? path.slice(1, -1).replace(/\\([0-7]{3}|.)/g, (_, c: string) => (c.length === 3 ? String.fromCharCode(parseInt(c, 8)) : (ESCAPES[c] ?? c))) : path
export function pathOfPart(part: string): string | undefined {
  const lines = part.split('\n', 12)
  const field = (prefix: string) => lines.find((l) => l.startsWith(prefix))?.slice(prefix.length).replace(/\t$/, '')
  const renamed = field('rename to ')
  if (renamed) return unquote(renamed)
  const now = field('+++ ')
  if (now && now !== '/dev/null') return unquote(now).replace(/^b\//, '')
  const was = field('--- ')
  if (was && was !== '/dev/null') return unquote(was).replace(/^a\//, '')
  // No hunks (a binary file, or only its mode changed): "diff --git a/x b/x".
  const head = lines[0]!.match(/^diff --git (?:a\/.+|"a\/.+") (b\/.+|"b\/.+")$/)
  return head ? unquote(head[1]!).slice(2) : undefined
}

// git diff's text cut into each file's part.
export function splitDiff(text: string): BranchDiffs {
  const parts = new Map<string, string>()
  const starts = [...text.matchAll(/^diff --git /gm)].map((m) => m.index!)
  starts.forEach((start, i) => {
    const part = text.slice(start, starts[i + 1] ?? text.length)
    const path = pathOfPart(part)
    if (path !== undefined) parts.set(path, part)
  })
  return parts
}

export function createBranchReads() {
  const kept = new Map<string, Promise<BranchReads>>()
  const diffs = new Map<string, Promise<string>>()
  const wholes = new Map<string, Promise<BranchDiffs>>()
  const clashes = new Map<string, Promise<boolean | undefined>>()
  const keep = <T>(map: Map<string, T>, key: string, value: T) => {
    map.set(key, value)
    if (map.size > KEPT) map.delete(map.keys().next().value!)
    return value
  }
  // A failed read isn't kept, so the next draw tries again. Nor is one counted from a branch's name rather than a
  // commit (the default branch, which moves): only commits never change.
  const unkeepOnError = <T>(map: Map<string, Promise<T>>, key: string, value: Promise<T>, below: string | undefined) => {
    if (!below || !/^[0-9a-f]{40}$/.test(below)) return value
    value.catch(() => map.get(key) === value && map.delete(key))
    return keep(map, key, value)
  }

  // The branch's commits (newest first) and files. below...tip: the changes since the two parted, as a pull request
  // shows them, so a branch behind the one below it doesn't list that one's newer work as removed.
  const reads = (run: Run, repo: string, below: string | undefined, tip: string): Promise<BranchReads> => {
    const key = `${repo}\n${below ?? ''}\n${tip}`
    const found = kept.get(key)
    if (found) return found
    const range = below ? [`${below}..${tip}`] : [tip]
    const read = Promise.all([
      git(run, repo, ['log', `--format=${LOG_FORMAT}`, ...range, '--']),
      below ? git(run, repo, ['diff', '--numstat', '-z', '--find-renames', `${below}...${tip}`, '--']) : Promise.resolve(''),
    ]).then(([log, numstat]) => {
      const all = parseCommits(log)
      return { commits: all.slice(0, COMMITS_MAX), more: Math.max(0, all.length - COMMITS_MAX), files: parseNumstat(numstat) }
    })
    return unkeepOnError(kept, key, read, below)
  }

  // One file's diff on the branch. from: a rename's old path, which git needs too.
  const diff = (run: Run, repo: string, below: string, tip: string, file: string, from?: string): Promise<string> => {
    const key = `${repo}\n${below}\n${tip}\n${file}`
    const found = diffs.get(key)
    if (found) return found
    const paths = from ? [from, file] : [file]
    return unkeepOnError(diffs, key, git(run, repo, [...PLAIN_NAMES, 'diff', `-U${CONTEXT}`, '--find-renames', `${below}...${tip}`, '--', ...paths]), below)
  }

  // Every file's diff on the branch at once, cut by file: the Files view shows them all in one scroll. whitespace: leave
  // out lines whose only change is whitespace, as git diff -w does.
  const diffs_ = (run: Run, repo: string, below: string, tip: string, whitespace = false): Promise<BranchDiffs> => {
    const key = `${repo}\n${below}\n${tip}${whitespace ? '\n-w' : ''}`
    const found = wholes.get(key)
    if (found) return found
    const read = git(run, repo, [...PLAIN_NAMES, 'diff', `-U${CONTEXT}`, ...(whitespace ? ['-w'] : []), '--find-renames', `${below}...${tip}`, '--']).then(splitDiff)
    return unkeepOnError(wholes, key, read, below)
  }

  // One commit's own diff. A commit never changes, so it's kept.
  const commit = (run: Run, repo: string, sha: string, whitespace = false): Promise<string> => {
    const key = `${repo}\n${sha}${whitespace ? '\n-w' : ''}`
    const found = diffs.get(key)
    if (found) return found
    const read = git(run, repo, [...PLAIN_NAMES, 'show', '--format=', `-U${CONTEXT}`, ...(whitespace ? ['-w'] : []), '--find-renames', sha, '--'])
    read.catch(() => diffs.get(key) === read && diffs.delete(key))
    return keep(diffs, key, read)
  }

  // Whether the branch's work would clash with the branch below it, as merging them would find, without touching any
  // folder: true, false, or undefined when git can't tell (too old for merge-tree --write-tree, say).
  const clash = (run: Run, repo: string, below: string, tip: string): Promise<boolean | undefined> => {
    const key = `${repo}\n${below}\n${tip}`
    const found = clashes.get(key)
    if (found) return found
    const read = run('git', ['-C', repo, 'merge-tree', '--write-tree', '--no-messages', '--name-only', below, tip], { cwd: repo, timeoutMs: GIT_TIMEOUT_MS }).then(
      (r) => (r.code === 0 ? false : r.code === 1 ? true : undefined),
      () => undefined,
    )
    if (!/^[0-9a-f]{40}$/.test(below)) return read
    return keep(clashes, key, read)
  }

  return { reads, diff, diffs: diffs_, commit, clash }
}
