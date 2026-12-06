// GitHub's word on a repo's branches, as an extra on top of git's: each open pull request's number, title and checks,
// from one gh pr list per repo, kept PR_TTL_MS. It never holds up a draw: the branches show from git at once, and
// when gh answers, the tab and pop-out draw again with its extras. No gh, not signed in, no network: nothing shows,
// and nothing says so.
import type { ExtensionHost, ExtensionListItem, ExtensionView } from '@kothar/extension-api'
import type { BranchGroup } from './stack-view.ts'
import type { Branch } from './stacks.ts'

type Run = ExtensionHost['run']
const GH_TIMEOUT_MS = 15_000
// Pull requests read per repo: a long stack has one a branch.
const LIMIT = 300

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
    const checks = checksOf(pr.statusCheckRollup)
    by.set(pr.headRefName, { number: pr.number, title: String(pr.title ?? ''), url: String(pr.url ?? ''), ...(checks && { checks }) })
  }
  return by
}

export async function readPrList(run: Run, repo: string, checksOf: (rollup: unknown) => BranchPr['checks']) {
  try {
    const fields = 'number,title,headRefName,url,statusCheckRollup'
    const result = await run('gh', ['pr', 'list', '--state', 'open', '--limit', String(LIMIT), '--json', fields], { cwd: repo, timeoutMs: GH_TIMEOUT_MS })
    return result.code === 0 ? parsePrList(result.stdout, checksOf) : undefined
  } catch {
    return undefined
  }
}

// Per repo, the pull requests last read, when, and whether a read is under way. now: the extension's clock.
export function createPrLists(checksOf: (rollup: unknown) => BranchPr['checks'], now: () => number, ttl: number) {
  type Kept = { at: number; prs?: Map<string, BranchPr>; reading?: boolean }
  const kept = new Map<string, Kept>()
  const sameAs = (a?: Map<string, BranchPr>, b?: Map<string, BranchPr>) => JSON.stringify(a ? [...a] : null) === JSON.stringify(b ? [...b] : null)
  // What's known now, starting a read in the background when it's older than ttl. changed: called when a read brings
  // something different, to draw again.
  const prsOf = (run: Run, repo: string, changed: () => void) => {
    const entry = kept.get(repo)
    if (entry && (entry.reading || now() - entry.at < ttl)) return entry.prs
    const next: Kept = { at: now(), reading: true, ...(entry?.prs && { prs: entry.prs }) }
    kept.set(repo, next)
    void readPrList(run, repo, checksOf).then((prs) => {
      next.reading = false
      const before = next.prs
      if (prs) next.prs = prs
      else delete next.prs
      if (!sameAs(before, next.prs)) changed()
    })
    return entry?.prs
  }
  return { prsOf, forget: (repo: string) => kept.delete(repo) }
}

// How a pull request's checks read on a mark.
const CHECKS_TONE = { passing: 'success', failing: 'error', running: 'muted' } as const

export const prBadge = (pr: BranchPr): NonNullable<ExtensionListItem['badges']>[number] => ({
  text: `#${pr.number}`,
  tone: pr.checks ? CHECKS_TONE[pr.checks] : 'faint',
  hint: [`Pull request #${pr.number}`, ...(pr.checks ? [`checks ${pr.checks}`] : [])].join(' · '),
})

// A card's mark from GitHub: how many of its branches' pull requests have failing checks.
export function needALook(group: BranchGroup, prs: Map<string, BranchPr> | undefined): NonNullable<ExtensionListItem['badges']> {
  if (!prs) return []
  const failing = group.branches.filter((b) => prs.get(b.name)?.checks === 'failing').length
  return failing ? [{ text: `${failing} need${failing === 1 ? 's' : ''} a look`, tone: 'error', hint: 'Pull requests whose checks are failing' }] : []
}

// The chosen branch's pull request, as a link line in the pop-out.
export function prLine(b: Branch, prs: Map<string, BranchPr> | undefined): ExtensionView[] {
  const pr = prs?.get(b.name)
  if (!pr) return []
  const words = [`Pull request #${pr.number}`, ...(pr.checks ? [`checks ${pr.checks}`] : [])].join(' · ')
  return [pr.url ? { type: 'link', text: words, url: pr.url } : { type: 'text', text: words, tone: 'muted', small: true }]
}
