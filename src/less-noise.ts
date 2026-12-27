import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { ExtensionHost, ExtensionStorage } from '@kothar/extension-api'
import type { Group } from './review.ts'

type Run = ExtensionHost['run']

// Lines of context git gives each diff, so the view can fold long unchanged runs and open them in place.
export const DIFF_CONTEXT = 25

// Before every git command whose diffs are read by file: names as they are, in any language, not as \303\251 (git's
// default), and with git's usual a/ and b/ before them whatever the user's own config says.
export const PLAIN_NAMES = ['-c', 'core.quotePath=false', '-c', 'diff.noprefix=false', '-c', 'diff.mnemonicPrefix=false']

export const VIEWED_FILE = 'review-viewed.json'

const LOCK_FILES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
  'deno.lock',
  'Cargo.lock',
  'Gemfile.lock',
  'poetry.lock',
  'Pipfile.lock',
  'uv.lock',
  'pdm.lock',
  'composer.lock',
  'go.sum',
  'flake.lock',
  'mix.lock',
  'Podfile.lock',
  'pubspec.lock',
  'packages.lock.json',
  'gradle.lockfile',
])

/** What kind of file nobody reads line by line a path is, by its name alone: a lock file, minified code or a source map. */
export function generatedKind(path: string): string | undefined {
  const name = basename(path)
  if (LOCK_FILES.has(name)) return 'lock file'
  if (/\.min\.(js|mjs|cjs|css)$/i.test(name)) return 'minified'
  if (/\.(js|mjs|cjs|css)\.map$/i.test(name)) return 'source map'
  return undefined
}

/** The paths `git check-attr -z linguist-generated diff` marks generated: linguist-generated set, or -diff. */
export function generatedByAttributes(out: string): Set<string> {
  const parts = out.split('\0')
  const marked = new Set<string>()
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const [path = '', attr, value] = [parts[i], parts[i + 1], parts[i + 2]]
    if (attr === 'linguist-generated' && (value === 'set' || value === 'true')) marked.add(path)
    if (attr === 'diff' && value === 'unset') marked.add(path)
  }
  return marked
}

export async function attributeKinds(run: Run, cwd: string, files: string[]): Promise<Set<string>> {
  if (!files.length || !existsSync(join(cwd, '.gitattributes'))) return new Set()
  const result = await run('git', ['-C', cwd, 'check-attr', '-z', 'linguist-generated', 'diff', '--', ...files], { cwd, timeoutMs: 30_000 })
  return result.code === 0 ? generatedByAttributes(result.stdout) : new Set()
}

export const viewKey = (path: string, group: Group, file: string) => `${path}\n${group}\n${file}`

/** Files marked viewed, each with the fingerprint of the file as it was then. */
export function loadViewed(storage: ExtensionStorage): Record<string, string> {
  try {
    const saved = JSON.parse(storage.read(VIEWED_FILE) ?? '{}')
    return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {}
  } catch {
    return {}
  }
}

/** Ticks for files no longer listed in a repo that is: listed holds each shown repo's path and its files' view keys. */
export function staleTicks(viewed: Record<string, string>, repos: Set<string>, listed: Set<string>) {
  return Object.keys(viewed).filter((id) => repos.has(id.slice(0, id.indexOf('\n'))) && !listed.has(id))
}

export function saveViewed(storage: ExtensionStorage, viewed: Record<string, string>) {
  if (Object.keys(viewed).length) storage.write(VIEWED_FILE, `${JSON.stringify(viewed, null, 2)}\n`)
  else storage.remove(VIEWED_FILE)
}

// Files read once and changed since: by view key, the blob each was read at. A tick that goes because its file changed
// leaves its blob here, so Files changed can show only what's new since; ticking the file again clears it.
export const READ_AT_FILE = 'review-read-at.json'

export function loadReadAt(storage: ExtensionStorage): Record<string, string> {
  try {
    const saved = JSON.parse(storage.read(READ_AT_FILE) ?? '{}')
    return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {}
  } catch {
    return {}
  }
}

export function saveReadAt(storage: ExtensionStorage, readAt: Record<string, string>) {
  if (Object.keys(readAt).length) storage.write(READ_AT_FILE, `${JSON.stringify(readAt, null, 2)}\n`)
  else storage.remove(READ_AT_FILE)
}

/** The file's blob as it is on disk now, written into the repo's objects (local only) so it can be diffed later. */
export async function keepBlob(run: Run, cwd: string, file: string): Promise<string | undefined> {
  if (!existsSync(join(cwd, file))) return undefined
  const result = await run('git', ['-C', cwd, 'hash-object', '-w', '--', file], { cwd, timeoutMs: 30_000 })
  return result.code === 0 ? result.stdout.trim() || undefined : undefined
}

/** What changed in a file between two blobs, as a diff of that file (git's blob headers named as the file). */
export async function blobDiff(run: Run, cwd: string, file: string, from: string, to: string, whitespace = false): Promise<string | undefined> {
  const result = await run('git', ['-C', cwd, 'diff', `-U${DIFF_CONTEXT}`, ...(whitespace ? ['-w'] : []), from, to], { cwd, timeoutMs: 30_000 })
  if (result.code !== 0 || !result.stdout.includes('\n@@')) return undefined
  const body = result.stdout.slice(result.stdout.indexOf('\n@@') + 1)
  return `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n${body}`
}

/** Each file's blob id now (working tree if uncommitted, else HEAD; "gone" once deleted), to tell if it changed. */
export async function fingerprints(run: Run, cwd: string, group: Group, files: string[]): Promise<Map<string, string>> {
  const found = new Map<string, string>()
  if (!files.length) return found
  const git = (args: string[]) => run('git', ['-C', cwd, ...args], { cwd, timeoutMs: 30_000 })
  if (group === 'uncommitted') {
    const present = files.filter((f) => existsSync(join(cwd, f)))
    if (present.length) {
      const result = await git(['hash-object', '--', ...present])
      const ids = result.code === 0 ? result.stdout.trim().split('\n') : []
      present.forEach((f, i) => ids[i] && found.set(f, ids[i]!))
    }
  } else {
    const result = await git(['ls-tree', '-z', 'HEAD', '--', ...files])
    for (const entry of result.code === 0 ? result.stdout.split('\0') : []) {
      const match = entry.match(/^\S+ \S+ (\S+)\t([\s\S]+)$/)
      if (match) found.set(match[2]!, match[1]!)
    }
  }
  for (const f of files) if (!found.has(f)) found.set(f, 'gone')
  return found
}
