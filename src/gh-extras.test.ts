import { describe, expect, it } from 'vitest'
import type { ExtensionHost } from '@kothar/extension-api'
import { createPrLists, needALook, parsePrList, prBadge, prLine } from './gh-extras.ts'
import { checksOf } from './index.ts'
import type { Branch } from './stacks.ts'

const branch = (name: string): Branch => ({ name, tip: 'a', date: 1, subject: name, local: true, pushed: true, adds: 1, merged: false })
const LIST = JSON.stringify([
  { number: 7, title: 'Totals in the cart', headRefName: 'ux/a', url: 'https://x/7', statusCheckRollup: [{ conclusion: 'FAILURE' }] },
  { number: 8, title: 'Refunds', headRefName: 'ux/b', url: 'https://x/8', statusCheckRollup: [{ conclusion: 'SUCCESS' }] },
])

describe('GitHub extras', () => {
  it('reads gh pr list by branch, and nothing from output it can’t read', () => {
    const prs = parsePrList(LIST, checksOf)!
    expect(prs.get('ux/a')).toEqual({ number: 7, title: 'Totals in the cart', url: 'https://x/7', checks: 'failing' })
    expect(parsePrList('not json', checksOf)).toBeUndefined()
    expect(parsePrList('{"number":1}', checksOf)).toBeUndefined()
  })

  it('marks a card with how many pull requests need a look, a row with its number, the pop-out with a link', () => {
    const prs = parsePrList(LIST, checksOf)!
    const group = { key: 'stack:ux/b', kind: 'stack' as const, branches: [branch('ux/a'), branch('ux/b')], newest: 1 }
    expect(needALook(group, prs)).toEqual([expect.objectContaining({ text: '1 needs a look', tone: 'error' })])
    expect(needALook(group, undefined)).toEqual([])
    expect(prBadge(prs.get('ux/b')!)).toEqual({ text: '#8', tone: 'success', hint: 'Pull request #8 · checks passing' })
    expect(prLine(branch('ux/a'), prs)).toEqual([{ type: 'link', text: 'Pull request #7 · checks failing', url: 'https://x/7' }])
    expect(prLine(branch('ux/c'), prs)).toEqual([])
  })

  it('never waits for gh: what it knows now, then a redraw when gh answers, and one read a while', async () => {
    let clock = 0
    let calls = 0
    let answer = LIST
    const run: ExtensionHost['run'] = async () => {
      calls++
      return { code: 0, stdout: answer, stderr: '' }
    }
    const lists = createPrLists(checksOf, () => clock, 60_000)
    let redraws = 0
    expect(lists.prsOf(run, '/r', () => redraws++)).toBeUndefined()
    await new Promise((r) => setTimeout(r, 0))
    expect(redraws).toBe(1)
    expect(lists.prsOf(run, '/r', () => redraws++)!.get('ux/b')!.number).toBe(8)
    expect(calls).toBe(1)
    // Past the while, it reads again, and draws again only if something changed.
    clock = 60_000
    lists.prsOf(run, '/r', () => redraws++)
    await new Promise((r) => setTimeout(r, 0))
    expect([calls, redraws]).toEqual([2, 1])
    clock = 120_000
    answer = '[]'
    lists.prsOf(run, '/r', () => redraws++)
    await new Promise((r) => setTimeout(r, 0))
    expect(redraws).toBe(2)
  })

  it('shows nothing, and no error, without gh', async () => {
    const run: ExtensionHost['run'] = async () => ({ code: null, stdout: '', stderr: 'spawn gh ENOENT' })
    const lists = createPrLists(checksOf, () => 0, 60_000)
    let redraws = 0
    lists.prsOf(run, '/r', () => redraws++)
    await new Promise((r) => setTimeout(r, 0))
    expect([lists.prsOf(run, '/r', () => redraws++), redraws]).toEqual([undefined, 0])
  })
})
