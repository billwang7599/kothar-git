// Builds a test repo of stacked branches in one git fast-import, so a 137-branch stack takes a moment, not a commit per
// branch. Used by stacks.test.ts and the Git tab's screenshots.
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

export type StackRepoSpec = {
  // A stack of this many branches, each one commit on the one before, all pushed. Named ux/stack-1 … ux/stack-N.
  stack: number
  // Branches on main of their own, pushed: ux/single-1 …
  singles?: number
  // Branches on main never pushed: wip/local-1 …
  localOnly?: number
  // Branches already in main: done/merged-1 …
  merged?: number
  // The branch checked out (default main).
  checkout?: string
}

const sh = (cwd: string, args: string[], input?: string) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=T', '-c', 'user.email=t@t', ...args], { encoding: 'utf8', ...(input !== undefined && { input }) })

export function makeStackRepo(dir: string, spec: StackRepoSpec) {
  sh(dir, ['init', '-q', '-b', 'main'])
  let mark = 0
  let time = 1_700_000_000
  const lines: string[] = []
  const data = (text: string) => `data ${Buffer.byteLength(text)}\n${text}`
  const commit = (ref: string, message: string, file: string, from?: number) => {
    mark++
    time += 60
    lines.push(`commit ${ref}`, `mark :${mark}`, `committer T <t@t> ${time} +0000`, data(message))
    if (from) lines.push(`from :${from}`)
    lines.push(`M 644 inline ${file}`, data(`${message}\n`))
    return mark
  }
  const reset = (ref: string, at: number) => lines.push(`reset ${ref}`, `from :${at}`)
  const root = commit('refs/heads/main', 'First commit', 'README.md')
  // Merged branches: their commits are on main.
  let main = root
  for (let i = 1; i <= (spec.merged ?? 0); i++) {
    main = commit('refs/heads/main', `Merged work ${i}`, `merged-${i}.txt`, main)
    reset(`refs/heads/done/merged-${i}`, main)
  }
  reset('refs/remotes/origin/main', main)
  let below = main
  for (let i = 1; i <= spec.stack; i++) {
    below = commit(`refs/heads/ux/stack-${i}`, `Stack step ${i}: change part ${i}`, `stack/part-${i}.txt`, below)
    reset(`refs/remotes/origin/ux/stack-${i}`, below)
  }
  for (let i = 1; i <= (spec.singles ?? 0); i++) {
    const at = commit(`refs/heads/ux/single-${i}`, `Single change ${i}`, `single-${i}.txt`, main)
    reset(`refs/remotes/origin/ux/single-${i}`, at)
  }
  for (let i = 1; i <= (spec.localOnly ?? 0); i++) commit(`refs/heads/wip/local-${i}`, `Local try ${i}`, `local-${i}.txt`, main)
  sh(dir, ['fast-import', '--quiet'], `${lines.join('\n')}\n`)
  sh(dir, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'])
  sh(dir, ['remote', 'add', 'origin', 'https://example.invalid/repo.git'])
  sh(dir, ['checkout', '-q', '-f', spec.checkout ?? 'main'])
  writeFileSync(join(dir, '.git', 'info', 'exclude'), '')
  return dir
}
