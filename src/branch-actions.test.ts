import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ExtensionHost, ExtensionView } from '@kothar/extension-api'
import { sandboxingMachine } from '@kothar/core/test-machine'
import { backToMain, branchActions, deleteBranch, tryIt } from './branch-actions.ts'
import { makeStackRepo } from './fixtures/stack-repo.ts'
import { readStacks } from './stacks.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function tempDir() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kothar-branch-actions-')))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const run: ExtensionHost['run'] = (command, args, options) => sandboxingMachine.run(command, args, { ...options, cwd: options?.cwd ?? process.cwd() })
const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=T', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim()
const current = (dir: string) => sh(dir, 'branch', '--show-current')

describe('Try it', () => {
  it('switches the folder to the branch, and back to main', async () => {
    const dir = makeStackRepo(tempDir(), { stack: 2 })
    const stacks = await readStacks(run, dir)
    await tryIt(run, dir, stacks.byName.get('ux/stack-2')!, false)
    expect(current(dir)).toBe('ux/stack-2')
    await backToMain(run, dir, 'main', false)
    expect(current(dir)).toBe('main')
  })

  it('makes a branch only on origin a local one following it', async () => {
    const dir = makeStackRepo(tempDir(), { stack: 1 })
    sh(dir, 'branch', '-D', 'ux/stack-1')
    const stacks = await readStacks(run, dir)
    const remote = stacks.byName.get('ux/stack-1')!
    expect(remote.local).toBe(false)
    await tryIt(run, dir, remote, false)
    expect(current(dir)).toBe('ux/stack-1')
    expect(sh(dir, 'rev-parse', '--abbrev-ref', 'ux/stack-1@{upstream}')).toBe('origin/ux/stack-1')
  })

  it('refuses, changing nothing, while the folder has changes not committed or an agent works', async () => {
    const dir = makeStackRepo(tempDir(), { stack: 1 })
    const stacks = await readStacks(run, dir)
    const b = stacks.byName.get('ux/stack-1')!
    await expect(tryIt(run, dir, b, true)).rejects.toThrow('An agent is working in this space')
    writeFileSync(join(dir, 'README.md'), 'edited\n')
    await expect(tryIt(run, dir, b, false)).rejects.toThrow(/has changes not committed yet.*Nothing was changed/)
    expect(current(dir)).toBe('main')
    expect(sh(dir, 'status', '--porcelain')).toBe('M README.md')
  })

  it('refuses a branch another folder has open', async () => {
    const dir = makeStackRepo(tempDir(), { stack: 1 })
    const copy = join(tempDir(), 'copy')
    sh(dir, 'worktree', 'add', '-q', copy, 'ux/stack-1')
    const stacks = await readStacks(run, dir)
    await expect(tryIt(run, dir, stacks.byName.get('ux/stack-1')!, false)).rejects.toThrow('It’s open in copy')
  })
})

describe('Delete', () => {
  it('deletes a branch whose work is in main, with git branch -d', async () => {
    const dir = makeStackRepo(tempDir(), { stack: 0, merged: 1 })
    const stacks = await readStacks(run, dir)
    await deleteBranch(run, dir, stacks.byName.get('done/merged-1')!)
    expect(sh(dir, 'branch', '--list', 'done/merged-1')).toBe('')
  })

  it('keeps a branch whose work would be lost, saying why, and never forces', async () => {
    const dir = makeStackRepo(tempDir(), { stack: 0, localOnly: 1 })
    const stacks = await readStacks(run, dir)
    await expect(deleteBranch(run, dir, stacks.byName.get('wip/local-1')!)).rejects.toThrow('Git kept wip/local-1: its work isn’t in main or pushed yet')
    expect(sh(dir, 'branch', '--list', 'wip/local-1')).toContain('wip/local-1')
  })

  it('refuses the folder’s own branch and one only on origin', async () => {
    const dir = makeStackRepo(tempDir(), { stack: 2, checkout: 'ux/stack-2' })
    sh(dir, 'branch', '-D', 'ux/stack-1')
    const stacks = await readStacks(run, dir)
    await expect(deleteBranch(run, dir, stacks.byName.get('ux/stack-2')!)).rejects.toThrow('This folder is on it')
    await expect(deleteBranch(run, dir, stacks.byName.get('ux/stack-1')!)).rejects.toThrow('only on origin')
  })
})

describe('the pop-out’s buttons', () => {
  it('asks before Try it and Delete, and draws them disabled, with the reason, when they can’t run', async () => {
    const dir = makeStackRepo(tempDir(), { stack: 2, checkout: 'ux/stack-1' })
    const stacks = await readStacks(run, dir)
    const [tryButton, menu] = branchActions(stacks.byName.get('ux/stack-2')!, stacks, dir, false) as [Extract<ExtensionView, { type: 'button' }>, Extract<ExtensionView, { type: 'menu' }>]
    expect(tryButton).toMatchObject({ label: 'Try it', variant: 'primary', confirm: { ok: 'Switch' } })
    expect(menu.items.map((i) => ('label' in i ? i.label : '—'))).toEqual(['Open in Terminal', 'Switch back to main', '—', 'Delete branch'])
    expect(menu.items.at(-1)).toMatchObject({ danger: true, confirm: { danger: true, ok: 'Delete' } })
    const [busy] = branchActions(stacks.byName.get('ux/stack-2')!, stacks, dir, true) as [Extract<ExtensionView, { type: 'button' }>]
    expect(busy).toMatchObject({ disabled: true, hint: expect.stringContaining('An agent is working') })
    const [here, hereMenu] = branchActions(stacks.byName.get('ux/stack-1')!, stacks, dir, false) as [Extract<ExtensionView, { type: 'button' }>, Extract<ExtensionView, { type: 'menu' }>]
    expect(here).toMatchObject({ label: 'You’re here', disabled: true })
    expect(hereMenu.items.at(-1)).toMatchObject({ disabled: true, hint: 'This folder is on it. Switch to another branch first' })
  })
})
