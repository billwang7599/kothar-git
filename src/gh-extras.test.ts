import { describe, expect, it } from 'vitest'
import { parsePrList } from './gh-extras.ts'
import { checksOf } from './index.ts'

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
})
