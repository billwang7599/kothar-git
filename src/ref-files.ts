// Reading git's refs from its files, without starting git: what a branch points at, and a fingerprint of the files a
// worktree's state depends on. A space with a hundred worktrees can't afford a git process per worktree to ask whether
// anything moved, but a few stat calls each are nothing. Only the files backend is read; a reftable repo answers
// "don't know" (undefined), and the caller asks git as before.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { gitDirsOf } from './rare-reads.ts'

const statOf = (file: string) => {
  try {
    const s = statSync(file)
    return `${s.mtimeMs}:${s.size}:${s.ino}`
  } catch {
    return '-'
  }
}

const readOf = (file: string) => {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
}

const SHA = /^[0-9a-f]{40,64}$/

// Where a short name such as main, origin/main or refs/heads/x may live, in git's own order of lookup.
const candidatesOf = (name: string) =>
  name.startsWith('refs/') ? [name] : [`refs/${name}`, `refs/tags/${name}`, `refs/heads/${name}`, `refs/remotes/${name}`, `refs/remotes/${name}/HEAD`]

// The commit a ref names, from git's files: its sha, null when there's surely no such ref, undefined when the files
// can't tell (reftable, a symbolic ref, an odd name), so the caller asks git.
export function refSha(path: string, name: string): string | null | undefined {
  const dirs = gitDirsOf(path)
  if (!dirs || !name || name.includes('..') || /[\s~^:?*[\\]/.test(name)) return undefined
  const { common } = dirs
  if (statOf(join(common, 'reftable')) !== '-') return undefined
  const packed = readOf(join(common, 'packed-refs')) ?? ''
  for (const ref of candidatesOf(name)) {
    const loose = readOf(join(common, ref))?.trim()
    if (loose !== undefined) return SHA.test(loose) ? loose : undefined
    const line = packed.split('\n').find((l) => l.endsWith(` ${ref}`))
    if (line) {
      const sha = line.slice(0, line.indexOf(' '))
      return SHA.test(sha) ? sha : undefined
    }
  }
  return null
}

// A fingerprint of what a worktree's state is read from, besides its files on disk: its HEAD, index and git folder
// (a merge or rebase starting or stopping), the shared refs and config, and the refs of the branch, its upstream and
// its base. git replaces each file it changes, so a change shows as a new mtime, size or inode. Edits to the worktree's
// own files aren't in it: those come from an agent's tool call or turn there, which marks the worktree to read again.
// undefined when there's no git folder to look at.
export function stateSignature(path: string, names: (string | undefined)[]): string | undefined {
  const dirs = gitDirsOf(path)
  if (!dirs) return undefined
  const { own, common } = dirs
  const files = [own, join(own, 'HEAD'), join(own, 'index'), join(common, 'config'), join(common, 'packed-refs'), join(common, 'refs/remotes/origin/HEAD')]
  for (const name of new Set(names.filter((n): n is string => !!n && n !== 'HEAD'))) for (const ref of candidatesOf(name)) files.push(join(common, ref))
  return files.map(statOf).join('|')
}

// The branch a worktree has checked out, from its HEAD file: its name, null when none is (detached), undefined when
// the file can't say (unreadable, or not a branch under refs/heads), so the caller asks git.
export function headBranchOf(path: string): string | null | undefined {
  const dirs = gitDirsOf(path)
  const head = dirs && readOf(join(dirs.own, 'HEAD'))?.trim()
  if (!head) return undefined
  if (SHA.test(head)) return null
  return head.match(/^ref: refs\/heads\/(.+)$/)?.[1]
}

// The commit a worktree has checked out, from its files: null when there's none yet, undefined when they can't say.
export function headShaOf(path: string): string | null | undefined {
  const dirs = gitDirsOf(path)
  const head = dirs && readOf(join(dirs.own, 'HEAD'))?.trim()
  if (!head) return undefined
  if (SHA.test(head)) return head
  const ref = head.match(/^ref: (refs\/.+)$/)?.[1]
  return ref ? refSha(path, ref) : undefined
}

// A fingerprint of what's the same for every worktree of a repo: its config (remotes), packed refs, origin's HEAD and
// its main or master branch, which the default branch and the remotes are read from.
export function repoSignature(path: string): string | undefined {
  const common = gitDirsOf(path)?.common
  if (!common) return undefined
  return ['config', 'packed-refs', 'refs/remotes/origin/HEAD', 'refs/heads/main', 'refs/heads/master'].map((f) => statOf(join(common, f))).join('|')
}

// A fingerprint of the files whether a branch counts as merged is read from, for the cleanup's sweeps (cleanup.ts): the
// shared config (upstreams) and packed refs, origin's HEAD and the branch it names, and the given full refs (the branch
// and its upstream). undefined for a reftable repo or one whose git folder can't be read, which is always asked again.
export function mergeSignature(path: string, refs: (string | undefined)[]): string | undefined {
  const common = gitDirsOf(path)?.common
  if (!common || statOf(join(common, 'reftable')) !== '-') return undefined
  const originHead = readOf(join(common, 'refs/remotes/origin/HEAD'))?.match(/^ref: (refs\/\S+)/)?.[1]
  const files = ['config', 'packed-refs', 'refs/remotes/origin/HEAD', originHead, ...refs]
  return files.map((f) => (f ? statOf(join(common, f)) : '')).join('|')
}

// A fingerprint of a repo's worktree list: git keeps one folder a worktree under worktrees/, with its HEAD (the branch
// it has checked out) and gitdir (where it is). undefined when there's no git folder to look at.
export function worktreesSignature(path: string): string | undefined {
  const common = gitDirsOf(path)?.common
  if (!common) return undefined
  const dir = join(common, 'worktrees')
  let names: string[] = []
  try {
    names = readdirSync(dir).sort()
  } catch {
    // No worktrees yet.
  }
  return [statOf(join(common, 'HEAD')), statOf(dir), ...names.map((n) => `${n}:${statOf(join(dir, n, 'HEAD'))}:${statOf(join(dir, n, 'gitdir'))}`)].join('|')
}
