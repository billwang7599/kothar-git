// GitHub's word on a repo's branches, as an extra on top of git's: each open pull request's number, title and checks,
// as the last Fetch read them (remote.ts). Nothing here reaches GitHub.

export type BranchPr = { number: number; title: string; url: string; checks?: 'passing' | 'failing' | 'running' }

// The pull requests by branch name, from gh pr list's JSON. checksOf: index.ts's reading of a check rollup.
export function parsePrList(out: string, checksOf: (rollup: unknown) => BranchPr['checks']): Map<string, BranchPr> | undefined {
  let list: unknown
  try {
    list = JSON.parse(out)
  } catch {
    return undefined
  }
  if (!Array.isArray(list)) return undefined
  const by = new Map<string, BranchPr>()
  for (const pr of list) {
    if (typeof pr?.number !== 'number' || typeof pr?.headRefName !== 'string') continue
    // From someone's fork: its branch name can match one of ours, but it isn't ours to show, move or stack on.
    if (pr.isCrossRepository === true) continue
    const checks = checksOf(pr.statusCheckRollup)
    by.set(pr.headRefName, { number: pr.number, title: String(pr.title ?? ''), url: String(pr.url ?? ''), ...(checks && { checks }) })
  }
  return by
}
