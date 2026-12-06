// What the stack pop-out can do to a branch, each asked first: Try it (switch the space's folder to it) and Delete (git
// branch -d, never -D). Both refuse with a plain reason rather than risk work: Try it while an agent works in the space,
// while the folder has changes not committed yet, or while another folder has the branch; Delete when the branch's
// work isn't in main or pushed, the folder is on it, or another folder has it. Nothing is stashed and nothing on origin
// is touched.
import { basename } from 'node:path'
import type { ExtensionHost, ExtensionMenuItem, ExtensionView } from '@kothar/extension-api'
import type { Branch, RepoStacks } from './stacks.ts'

type Run = ExtensionHost['run']
const GIT_TIMEOUT_MS = 30_000

async function git(run: Run, cwd: string, args: string[]) {
  const result = await run('git', ['-C', cwd, ...args], { cwd, timeoutMs: GIT_TIMEOUT_MS })
  if (result.code !== 0) throw new Error(result.stderr.trim().replace(/^(fatal|error): /, '') || `git ${args[0]} failed`)
  return result.stdout
}

// Why Try it can't run now, without asking git, or undefined when it can. busy: an agent is working in the space.
export function tryItBlock(b: Branch, busy: boolean): string | undefined {
  if (b.here) return 'This folder is on it already'
  if (b.worktree) return `It’s open in ${basename(b.worktree)}. Git lets a branch be in one folder at a time`
  if (busy) return 'An agent is working in this space. Try it once it’s done, so its files don’t change under it'
  return undefined
}

// Switches the folder to the branch: a branch only on origin becomes a local one following it. Refuses when the folder
// has changes not committed yet, which switching could carry over or lose; untracked files git keeps as they are.
export async function tryIt(run: Run, folder: string, b: Branch, busy: boolean) {
  const blocked = tryItBlock(b, busy)
  if (blocked) throw new Error(blocked)
  const changed = (await git(run, folder, ['status', '--porcelain', '--untracked-files=no'])).trim()
  if (changed) {
    throw new Error(`${basename(folder)} has changes not committed yet. Commit them (or ask the agent to), then try again. Nothing was changed`)
  }
  await git(run, folder, b.local ? ['switch', b.name] : ['switch', '--track', `origin/${b.name}`])
}

// Switches the folder back to the default branch, with the same care.
export async function backToMain(run: Run, folder: string, baseName: string, busy: boolean) {
  if (busy) throw new Error('An agent is working in this space. Switch back once it’s done')
  const changed = (await git(run, folder, ['status', '--porcelain', '--untracked-files=no'])).trim()
  if (changed) throw new Error(`${basename(folder)} has changes not committed yet. Commit them first. Nothing was changed`)
  await git(run, folder, ['switch', baseName])
}

// Why Delete can't run, without asking git, or undefined when it can.
export function deleteBlock(b: Branch): string | undefined {
  if (!b.local) return 'It’s only on origin. Delete it there, such as on GitHub'
  if (b.here) return 'This folder is on it. Switch to another branch first'
  if (b.worktree) return `It’s open in ${basename(b.worktree)}`
  return undefined
}

// git branch -d: deletes only a branch whose work is in main or pushed. Never -D: git's refusal is the safety.
export async function deleteBranch(run: Run, folder: string, b: Branch, baseName = 'main') {
  const blocked = deleteBlock(b)
  if (blocked) throw new Error(blocked)
  try {
    await git(run, folder, ['branch', '-d', b.name])
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/not fully merged/i.test(message)) {
      throw new Error(`Git kept ${b.name}: its work isn’t in ${baseName} or pushed yet, so deleting it would lose it`)
    }
    throw error
  }
}

// The pop-out's actions for a branch: Try it, then the ⋯ menu (Open in Terminal, Switch back to main, Delete). folder:
// the space's folder the branch would be tried in.
export function branchActions(b: Branch, stacks: Pick<RepoStacks, 'baseName' | 'byName'>, folder: string, busy: boolean): ExtensionView[] {
  const name = basename(folder)
  const base = stacks.baseName ?? 'main'
  const tryBlock = tryItBlock(b, busy)
  const tryButton: ExtensionView = {
    type: 'button',
    label: b.here ? 'You’re here' : 'Try it',
    variant: 'primary',
    action: { name: 'stack-try', value: b.name },
    ...(tryBlock
      ? { disabled: true, hint: tryBlock }
      : {
          confirm: {
            text: `Switch ${name} to ${b.name}?`,
            body: `Its files change to this branch’s, and agents in this space work on it from their next message. To go back, use ⋯ → Switch back to ${base}.`,
            ok: 'Switch',
          },
        }),
  }
  const onBranch = [...stacks.byName.values()].some((x) => x.here)
  const delBlock = deleteBlock(b)
  const items: ExtensionMenuItem[] = [
    { label: 'Open in Terminal', action: { name: 'stack-terminal', value: b.name } },
    ...(onBranch
      ? [
          {
            label: `Switch back to ${base}`,
            action: { name: 'stack-main' },
            ...(busy && { disabled: true, hint: 'An agent is working in this space' }),
          },
        ]
      : []),
    { type: 'divider' },
    {
      label: 'Delete branch',
      danger: true,
      action: { name: 'stack-delete', value: b.name },
      ...(delBlock
        ? { disabled: true, hint: delBlock }
        : {
            confirm: {
              text: `Delete the branch ${b.name}?`,
              body: `Only this Mac’s copy goes; the one on origin stays. Git refuses if its work isn’t in ${base} or pushed, so nothing is lost.`,
              ok: 'Delete',
              danger: true,
            },
          }),
    },
  ]
  return [tryButton, { type: 'menu', label: `More for ${b.name}`, items }]
}
