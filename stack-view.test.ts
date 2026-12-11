import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ExtensionHost, ExtensionView } from '@kothar/extension-api'
import { sandboxingMachine } from '@kothar/core/test-machine'
import { makeStackRepo } from './fixtures/stack-repo.ts'
import { branchesView, branchSide, groupCard, groupsOf, groupStatus, groupTitle, SINGLES_SHOWN, standsText } from './stack-view.ts'
import { readStacks, type Branch } from './stacks.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function tempDir() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kothar-stack-view-')))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const run: ExtensionHost['run'] = (command, args, options) => sandboxingMachine.run(command, args, { ...options, cwd: options?.cwd ?? process.cwd() })

const stacksOf = (spec: Parameters<typeof makeStackRepo>[1]) => {
  const dir = makeStackRepo(tempDir(), spec)
  return readStacks(run, dir).then((stacks) => ({ dir, stacks }))
}

describe('the tab’s branch cards', () => {
  it('shows a 137-branch stack as one card, titled by its newest work, with lone branches folded past three', async () => {
    const { stacks } = await stacksOf({ stack: 137, singles: 5, localOnly: 2, merged: 3 })
    const groups = groupsOf(stacks)
    // Lone branches are newer than the stack (the fixture makes them last), so they lead: newest on top.
    expect(groups.map((g) => g.kind)).toEqual(['single', 'single', 'single', 'stack', 'others', 'local', 'merged'])
    expect(groups.slice(0, SINGLES_SHOWN).map((g) => g.branches[0]!.name)).toEqual(['ux/single-5', 'ux/single-4', 'ux/single-3'])
    const stack = groups.find((g) => g.kind === 'stack')!
    expect(stack.branches).toHaveLength(137)
    expect(groupTitle(stack)).toBe('Stack step 137: change part 137')
    expect(groupStatus(stack)).toBe('137 branches')
    expect(groupTitle(groups[4]!)).toBe('Other branches')
    expect(groupStatus(groups[4]!)).toBe('2 branches')
    expect([groupTitle(groups[5]!), groupStatus(groups[5]!)]).toEqual(['Only on this Mac', '2 branches never pushed'])
    expect([groupTitle(groups[6]!), groupStatus(groups[6]!)]).toEqual(['Already in main', '3 branches, safe to delete'])
    expect(groupStatus(groups[0]!, stacks.baseName)).toBe('1 commit ahead of main')
  })

  it('marks the card whose branch the space’s folder is on, and says what isn’t pushed', async () => {
    const { stacks } = await stacksOf({ stack: 3, checkout: 'ux/stack-2' })
    const [stack] = groupsOf(stacks)
    const card = groupCard(stack!)
    expect(card.badges).toEqual([expect.objectContaining({ text: 'you’re here', tone: 'accent' })])
    // The branch names are in the hint, top first; the title is in words.
    expect(card.hint!.split('\n')).toEqual(['Branches that build on each other, newest on top', 'ux/stack-3', 'ux/stack-2', 'ux/stack-1'])
    const local: Branch = { ...stack!.branches[0]!, pushed: false }
    expect(groupStatus({ ...stack!, branches: [local, ...stack!.branches.slice(1)] })).toBe('3 branches · 1 not pushed')
  })

  it('lists a hundred branches in the hint as six and a count', async () => {
    const { stacks } = await stacksOf({ stack: 100 })
    const card = groupCard(groupsOf(stacks)[0]!)
    expect(card.hint!.split('\n').slice(-2)).toEqual(['ux/stack-95', 'and 94 more branches'])
  })

  it('leaves out a lone branch already shown as a checkout’s card', async () => {
    const { dir, stacks } = await stacksOf({ stack: 0, singles: 1, checkout: 'ux/single-1' })
    expect(groupsOf(stacks).map((g) => g.key)).toEqual(['branch:ux/single-1'])
    expect(groupsOf(stacks, new Set([dir]))).toEqual([])
    // With nothing left there's no Branches part at all: no heading over nothing.
    expect(branchesView(stacks, { hidden: new Set([dir]) })).toEqual([])
  })

  it('heads the cards with the repo’s name when a space has several', async () => {
    const { stacks } = await stacksOf({ stack: 2 })
    const [group] = branchesView(stacks, { repo: 'shop' }) as Extract<ExtensionView, { type: 'stack' }>[]
    expect(group).toMatchObject({ type: 'stack', group: 'Branches in shop' })
    expect(group!.children[0]).toMatchObject({ type: 'section', title: 'Stack step 2: change part 2' })
    expect(branchesView(stacks)[0]).toMatchObject({ type: 'stack', group: 'Branches' })
  })
})

describe('the stack pop-out’s parts', () => {
  const branch = (extra: Partial<Branch> = {}): Branch => ({ name: 'ux/a', tip: 'a'.repeat(40), date: 1, subject: 'Do a', local: true, pushed: true, adds: 2, merged: false, ...extra })

  it('says where a branch stands in one plain line', () => {
    const at = { baseName: 'main' }
    expect(standsText(branch(), at)).toBe('2 commits ahead of main · pushed, same as origin')
    expect(standsText(branch({ parent: 'ux/z', ahead: 1, behind: 3 }), at)).toBe('2 commits ahead of ux/z · 1 commit not pushed · 3 commits on origin not here yet')
    expect(standsText(branch({ pushed: false, here: true }), at)).toBe('2 commits ahead of main · not pushed · checked out here')
    expect(standsText(branch({ local: false, worktree: '/w/copy' }), at)).toBe('2 commits ahead of main · not on this Mac yet · open in copy')
    expect(standsText(branch({ merged: true, adds: 0 }), at)).toBe('Already in main · pushed, same as origin')
  })

  it('keeps a chosen branch in a long run’s middle in view rather than folding it away', () => {
    const branches = Array.from({ length: 8 }, (_, i) => branch({ name: `ux/s-${8 - i}`, subject: `Step ${8 - i}` }))
    const group = { key: 'stack:ux/s-1', kind: 'stack' as const, branches, newest: 1 }
    const items = (chosen: string) => {
      const side = branchSide(group, chosen, false) as Extract<ReturnType<typeof branchSide>, { type: 'stack' }>
      return (side.children[1] as { items: { label: string }[] }).items.map((i) => i.label)
    }
    expect(items('ux/s-8')).toEqual(['Step 8', 'Step 7', 'Step 6', '4 more branches', 'Step 1'])
    expect(items('ux/s-4')).toHaveLength(8)
  })
})
