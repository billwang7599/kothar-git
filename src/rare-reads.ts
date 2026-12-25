// What a repo's state needs that rarely changes: its upstream, whether HEAD has a commit, its default branch and whether
// it has a remote. Every read of the repo used to ask git for these again (four to six git calls of the nine or so a read
// makes); they're kept per repo and branch until git's own files say they may have changed. The Machine is this computer
// for now, so the file system can tell, as isRepo does.
import { readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

// upstreamRemote and upstreamRef: where the upstream really is, as git's config says (remote name, or '.' for a local
// branch; the branch's full ref there), never guessed by splitting upstream at a slash.
export type RareReads = { upstream?: string; upstreamRemote?: string; upstreamRef?: string; hasHead?: string; defaultBase?: string; remotes?: string }

// The repo's git folder (a worktree's own, which holds its HEAD) and the folder it shares with its main checkout (refs,
// config). undefined when .git can't be read.
export function gitDirsOf(path: string): { own: string; common: string } | undefined {
  const dotGit = join(path, '.git')
  try {
    if (statSync(dotGit).isDirectory()) return { own: dotGit, common: dotGit }
    const own = readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+)$/m)?.[1]?.trim()
    if (!own) return undefined
    const ownDir = resolve(path, own)
    let common = ownDir
    try {
      common = resolve(ownDir, readFileSync(join(ownDir, 'commondir'), 'utf8').trim())
    } catch {
      // No commondir: a submodule's or a separate git dir, which holds its own refs.
    }
    return { own: ownDir, common }
  } catch {
    return undefined
  }
}

const statOf = (file: string) => {
  try {
    const s = statSync(file)
    return `${s.mtimeMs}:${s.size}:${s.ino}`
  } catch {
    return '-'
  }
}

// A fingerprint of the git files the rare reads come from: HEAD, the config (remotes, upstreams), packed refs, origin's
// HEAD, main and master, and the branch's own ref and its usual remote-tracking ref. git writes each by replacing it, so
// a change shows as a new mtime or inode. undefined when there's no git folder to look at, which keeps nothing.
export function refsSignature(path: string, branch: string | undefined): string | undefined {
  const dirs = gitDirsOf(path)
  if (!dirs) return undefined
  const { own, common } = dirs
  const files = [
    join(own, 'HEAD'),
    join(common, 'config'),
    join(common, 'packed-refs'),
    join(common, 'refs/remotes/origin/HEAD'),
    join(common, 'refs/heads/main'),
    join(common, 'refs/heads/master'),
    ...(branch && branch !== 'HEAD' ? [join(common, 'refs/heads', branch), join(common, 'refs/remotes/origin', branch)] : []),
  ]
  return files.map(statOf).join('|')
}

// Per repo and branch, the rare reads and the signature they were read under.
export type RareCache = Map<string, { signature: string; reads: RareReads }>

export const rareKeyOf = (path: string, branch: string | undefined) => `${path}\n${branch ?? ''}`

// A shell command that may change what the rare reads say: any git or gh.
export const mayChangeRefs = (command: string) => /(^|[^\w-])(git|gh)(\s|$)/.test(command)
