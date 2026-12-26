// How many lines a new file adds. git counts only files it tracks, so a change of only new files read "+0 −0". The files
// are read from disk, as git diff would count them: a file with a NUL near its start is binary, a last line with no line
// break is still a line. Large files and those past the first COUNTED_MAX (a build folder nobody ignored) aren't read, and
// stay uncounted. A count is kept until the file's size or time changes, so a redraw reads nothing again.
import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { FileChange } from './numstat.ts'

export const COUNTED_MAX = 1000
const BYTES_MAX = 1024 * 1024
const AT_ONCE = 16
const KEPT_MAX = 5000
type Lines = Pick<FileChange, 'added' | 'removed' | 'binary'>
const kept = new Map<string, Lines>()

async function read(full: string): Promise<Lines> {
  const s = await lstat(full)
  // A link's one line is where it points.
  if (s.isSymbolicLink()) return { added: 1, removed: 0 }
  if (!s.isFile() || s.size > BYTES_MAX) return {}
  const bytes = await readFile(full)
  if (bytes.subarray(0, 8000).includes(0)) return { binary: true }
  let added = bytes.length && bytes.at(-1) !== 10 ? 1 : 0
  for (let at = bytes.indexOf(10); at >= 0; at = bytes.indexOf(10, at + 1)) added++
  return { added, removed: 0 }
}

// Puts each new file's lines on it. files: with seen (size and time on disk) set.
export async function countNewLines(path: string, files: FileChange[]) {
  const todo = files.filter((f) => f.untracked).slice(0, COUNTED_MAX)
  const next = async (): Promise<void> => {
    for (let f = todo.shift(); f; f = todo.shift()) {
      const key = `${path}\n${f.path}\n${f.seen}`
      const lines = kept.get(key) ?? (await read(join(path, f.path)).catch((): Lines => ({})))
      kept.delete(key)
      kept.set(key, lines)
      if (kept.size > KEPT_MAX) kept.delete(kept.keys().next().value!)
      Object.assign(f, lines)
    }
  }
  await Promise.all(Array.from({ length: AT_ONCE }, next))
}
