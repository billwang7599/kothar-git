// A changed file as git diff --numstat counts it, read from its output. Shared by a checkout's files (index.ts) and a
// branch's in the stack pop-out (branch-reads.ts).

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
  // Marked viewed once, and changed since: the blob it was read at, so the review can show only what's new.
  readAt?: string
  // Unmerged in a stopped merge, rebase, cherry-pick or revert.
  conflict?: boolean
  // An uncommitted file's size and time on disk when the review read it, so Stage and Commit can tell if it changed since.
  seen?: string
}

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
