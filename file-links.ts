import { closeSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs'
import { basename, extname, isAbsolute, relative, sep } from 'node:path'
import type { ExtensionView } from '@kothar/extension-api'

/** Biggest file the pop-out shows in full when a link opens a file with no changes. */
export const MAX_FILE_BYTES = 1024 * 1024
/** Most lines of that file it draws; a line further down moves the window to it. */
export const MAX_FILE_LINES = 5000

/** Where a file link points in the pop-out: its repo (a target's path), the file in it, and the line to go to. */
export type LinkedFile = { path: string; file: string; line?: number; key: string }

const realOr = (path: string) => {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** The repo of targetPaths that holds path (the innermost one) and the file's path in it, or nothing if none does. */
export function repoFileOf(path: string, targetPaths: string[]): { path: string; file: string } | undefined {
  const real = realOr(path)
  const found = targetPaths
    .map((target) => ({ target, file: relative(realOr(target), real) }))
    .filter(({ file }) => file !== '' && !file.startsWith(`..${sep}`) && file !== '..' && !isAbsolute(file))
    .sort((a, b) => a.file.length - b.file.length)[0]
  return found && { path: found.target, file: found.file.split(sep).join('/') }
}

// A file's first bytes hold a NUL: git's own test for binary.
const isBinary = (path: string) => {
  const fd = openSync(path, 'r')
  try {
    const head = Buffer.alloc(8000)
    return head.subarray(0, readSync(fd, head, 0, head.length, 0)).includes(0)
  } finally {
    closeSync(fd)
  }
}

/** The pop-out's main column for a linked file with no changes: its text, numbered, at the link's line. */
export function unchangedFileView(linked: LinkedFile, label: string): ExtensionView {
  const full = `${linked.path}/${linked.file}`
  const header = (badge: string): ExtensionView => ({
    type: 'row',
    justify: 'between',
    children: [
      { type: 'text', text: linked.file, mono: true, hint: `${label} · no changes` },
      {
        type: 'row',
        justify: 'end',
        children: [
          { type: 'badge', text: badge, hint: 'This file has no changes to review: it shows as it is on disk' },
          {
            type: 'button',
            label: 'Open in editor',
            variant: 'ghost',
            action: { name: 'edit', value: { path: linked.path, group: 'uncommitted', file: linked.file, ...(linked.line && { line: linked.line }) } },
            hint: 'Open the file in your editor, at the line the link named',
          },
        ],
      },
    ],
  })
  let size: number
  try {
    const stat = statSync(full)
    if (!stat.isFile()) return { type: 'stack', gap: 'tight', children: [header('No changes'), { type: 'empty', text: 'That isn’t a file.' }] }
    size = stat.size
  } catch {
    return { type: 'stack', gap: 'tight', children: [header('No changes'), { type: 'empty', text: 'That file isn’t there any more.' }] }
  }
  if (size > MAX_FILE_BYTES) {
    return { type: 'stack', gap: 'tight', children: [header('No changes'), { type: 'empty', text: 'Too large to show here. Open it in your editor.' }] }
  }
  if (isBinary(full)) {
    return { type: 'stack', gap: 'tight', children: [header('No changes'), { type: 'empty', text: 'A binary file. Open it in your editor.' }] }
  }
  const text = readFileSync(full, 'utf8').replace(/\n$/, '')
  const language = extname(linked.file).slice(1).toLowerCase() || basename(linked.file).toLowerCase()
  return {
    type: 'stack',
    gap: 'tight',
    children: [
      header('No changes'),
      {
        type: 'code',
        text,
        language,
        lineNumbers: true,
        fill: true,
        maxLines: MAX_FILE_LINES,
        ...(linked.line && { goTo: { key: linked.key, line: linked.line } }),
      },
    ],
  }
}
