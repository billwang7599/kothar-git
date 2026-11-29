import { createHash } from 'node:crypto'
import type { ExtensionDiffAnnotation, ExtensionListItem, ExtensionTone, ExtensionView } from '@kothar/extension-api'
import { countText, namesText, type CheckResults, type Problem, type Severity, type ToolOutcome } from './checks.ts'
import { anchorOf, type DiffRow, type Group, type ReviewComment } from './review.ts'

// What a repo's checks look like right now: the last results, whether files changed since, and the run in progress.
export type RepoChecks = {
  results?: CheckResults
  stale?: boolean
  progress?: (ToolOutcome | { name: string; state: 'running' } | undefined)[]
  names?: string[]
}

export const SETTINGS_LINK = 'kothar:settings/extension:git#setting-extension-git-checkCommands'
const ELSEWHERE_MAX = 100
const WORD: Record<Severity, string> = { error: 'Error', warning: 'Warning', info: 'Info' }

export const toneOf = (problems: Pick<Problem, 'severity'>[]): ExtensionTone =>
  problems.some((p) => p.severity === 'error') ? 'error' : problems.some((p) => p.severity === 'warning') ? 'warning' : 'muted'

// The problems in each changed file, and those in files the change didn't touch.
export function splitProblems(results: CheckResults | undefined, changed: Set<string>) {
  const byFile = new Map<string, { problem: Problem; index: number }[]>()
  const elsewhere: { problem: Problem; index: number }[] = []
  results?.problems.forEach((problem, index) => {
    if (changed.has(problem.file)) byFile.set(problem.file, [...(byFile.get(problem.file) ?? []), { problem, index }])
    else elsewhere.push({ problem, index })
  })
  return { byFile, elsewhere }
}

export const annotationsOf = (problems: { problem: Problem; index: number }[]): ExtensionDiffAnnotation[] =>
  problems.map(({ problem: p, index }) => ({
    line: p.line,
    ...(p.column !== undefined && { column: p.column }),
    severity: p.severity,
    message: p.message,
    source: p.source,
    ...(p.rule && { rule: p.rule }),
    id: String(index),
  }))

const outcomeText = (o: ToolOutcome | { name: string; state: 'running' } | undefined) => {
  if (!o) return 'waiting'
  if (o.state === 'running') return 'running…'
  if (o.state === 'done') return o.count ? `${o.count} ${o.count === 1 ? 'problem' : 'problems'}` : 'no problems'
  return o.state
}

// The lines about a run of one repo's checks: progress while it runs, else its outcome, each tool's error with its
// output under Details, and the way to make problems into comments.
export function checksView(path: string, checks: RepoChecks, toComment: number): ExtensionView[] {
  const { results, progress } = checks
  if (progress) {
    return [
      { type: 'text', text: 'Running checks…', tone: 'muted', small: true },
      {
        type: 'list',
        label: 'Checks',
        items: progress.map((o, i) => ({
          key: `${i}`,
          label: o?.name ?? checks.names?.[i] ?? `Check ${i + 1}`,
          detail: outcomeText(o),
          dot: !o ? 'faint' : o.state === 'running' ? 'accent' : o.state === 'failed' ? 'error' : 'success',
        })),
      },
    ]
  }
  if (!results) return []
  const ran = results.tools.filter((t) => t.state !== 'skipped')
  const skipped = results.tools.filter((t) => t.state === 'skipped')
  if (!ran.length && !skipped.length) {
    return [
      { type: 'empty', title: 'Nothing to run', text: 'This repo has no ESLint, Biome, tsc, Ruff, mypy, Pyright, clippy or go vet set up, and there are no custom commands.' },
      { type: 'link', text: 'Add a custom command in Settings', url: SETTINGS_LINK },
    ]
  }
  const views: ExtensionView[] = []
  if (checks.stale) {
    views.push({
      type: 'row',
      justify: 'between',
      children: [
        { type: 'text', text: 'From before the latest change', tone: 'warning', small: true, hint: 'Files changed after these checks ran, so lines may have moved. Problems are listed but not shown under lines.' },
        { type: 'button', label: 'Run again', variant: 'ghost', action: { name: 'checks', value: { path } } },
      ],
    })
  }
  const done = ran.filter((t) => t.state === 'done').map((t) => t.name)
  const total = results.problems.length + results.more
  if (done.length) {
    const from = `from ${namesText(done)}`
    if (!total) views.push({ type: 'text', text: `No problems ${from}`, tone: 'success', small: true })
    else {
      const counts = countText(results.problems)
      views.push({ type: 'text', text: `${counts} ${from}${results.more ? `, and ${results.more} more not shown` : ''}`, tone: toneOf(results.problems), small: true })
    }
  }
  for (const t of ran) {
    if (t.state === 'failed') {
      views.push({ type: 'text', text: t.error ?? `${t.name} failed`, tone: 'error', small: true })
      if (t.output?.trim()) views.push({ type: 'card', title: 'Details', open: false, children: [{ type: 'code', text: t.output, maxLines: 40 }] })
    } else if (t.state === 'stopped') {
      views.push({ type: 'text', text: `${t.name}: stopped`, tone: 'muted', small: true })
    }
  }
  if (skipped.length) {
    views.push({ type: 'text', text: `Not run: ${namesText(skipped.map((t) => t.name))} ${skipped.length === 1 ? 'isn’t' : 'aren’t'} installed`, tone: 'muted', small: true })
  }
  if (toComment && !checks.stale) {
    views.push({
      type: 'row',
      children: [
        {
          type: 'button',
          label: toComment === 1 ? 'Add the problem as a comment' : `Add all ${toComment} as comments`,
          variant: 'ghost',
          action: { name: 'problems-comment', value: { path } },
          hint: 'Each problem in a changed file becomes a review comment on its line. Send then sends them with your other comments.',
        },
      ],
    })
  }
  return views
}

// Problems in files the change didn't touch: Kothar can't tell whether the change caused them, so it says only where.
export function elsewhereView(path: string, elsewhere: { problem: Problem; index: number }[], stale = false): ExtensionView[] {
  if (!elsewhere.length) return []
  const shown = elsewhere.slice(0, ELSEWHERE_MAX)
  const items: ExtensionListItem[] = shown.map(({ problem: p, index }) => ({
    key: `p${index}`,
    label: `${p.file}:${p.line}`,
    path: true,
    description: `${WORD[p.severity]}: ${p.message}`,
    detail: p.rule ? `${p.source} · ${p.rule}` : p.source,
    dot: p.severity === 'error' ? 'error' : p.severity === 'warning' ? 'warning' : 'muted',
    action: { name: 'open-problem', value: { path, file: p.file, line: p.line } },
    hint: `Open ${p.file} at line ${p.line} in your editor`,
  }))
  return [
    {
      type: 'text',
      text: `In files this change didn’t touch · ${countText(elsewhere.map((e) => e.problem))}${stale ? ' · from before the latest change' : ''}`,
      tone: 'muted',
      small: true,
      hint: 'The checks don’t run on the base too, so Kothar can’t tell whether this change caused these.',
    },
    { type: 'list', label: 'Problems in files this change didn’t touch', items },
    ...(elsewhere.length > shown.length ? [{ type: 'text', text: `and ${elsewhere.length - shown.length} more`, tone: 'muted', small: true } satisfies ExtensionView] : []),
  ]
}

// A changed file's problems as a list, for when they can't go under their lines (the results are stale).
export function fileProblemsView(problems: { problem: Problem; index: number }[], path: string): ExtensionView[] {
  if (!problems.length) return []
  return [
    { type: 'text', text: `Problems in this file · from before the latest change`, tone: 'warning', small: true },
    {
      type: 'list',
      label: 'Problems in this file',
      items: problems.map(({ problem: p, index }) => ({
        key: `p${index}`,
        label: `Line ${p.line}`,
        description: `${WORD[p.severity]}: ${p.message}`,
        detail: p.rule ? `${p.source} · ${p.rule}` : p.source,
        dot: p.severity === 'error' ? 'error' : p.severity === 'warning' ? 'warning' : 'muted',
        action: { name: 'open-problem', value: { path, file: p.file, line: p.line } },
        hint: `Open line ${p.line} in your editor`,
      })),
    },
  ]
}

export const problemText = (p: Problem) => `${p.source}${p.rule ? ` ${p.rule}` : ''} ${p.severity}: ${p.message}`

export const problemCommentId = (path: string, p: Problem) =>
  `p${createHash('sha1').update(`${path}\0${p.file}\0${p.line}\0${p.source}\0${p.message}`).digest('hex').slice(0, 12)}`

// A problem as a review comment on its line: anchored to the diff's row when the diff shows the line, else on the line
// by its number, quoting it from the file as it is.
export function problemComment(target: { path: string; group: Group }, p: Problem, rows: DiffRow[], fileLines: string[], at: string): ReviewComment {
  const row = rows.findIndex((r) => r.commentable && r.new === p.line)
  const anchor = row >= 0 ? anchorOf(rows, row, row) : undefined
  const base = { id: problemCommentId(target.path, p), path: target.path, group: target.group, file: p.file, text: problemText(p), at }
  if (anchor) return { ...base, ...anchor }
  return { ...base, side: 'new', start: p.line, end: p.line, from: { new: p.line }, to: { new: p.line }, quote: ` ${fileLines[p.line - 1] ?? ''}` }
}
