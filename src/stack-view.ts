// The Git tab's branch cards: a repo's stacks (stacks.ts) as groups of branches, one card each, newest on top. A
// stack is one card however many branches it holds; lone branches get a card each, the fourth on fold into "Other
// branches"; branches never pushed and branches already in main get one quiet card each. Built from git alone, so
// it works offline; GitHub's pull requests only add to it (gh extras).
import { basename } from 'node:path'
import type { ExtensionAction, ExtensionListItem, ExtensionView } from '@kothar/extension-api'
import type { Branch, RepoStacks } from './stacks.ts'

// Lone branches shown as cards of their own; past this many, the older ones share the "Other branches" card.
export const SINGLES_SHOWN = 3

export type GroupKind = 'stack' | 'single' | 'others' | 'local' | 'merged'

// A card's branches, top first. key names the group for the pop-out: stack:<bottom branch>, branch:<name>, or the kind.
export type BranchGroup = { key: string; kind: GroupKind; branches: Branch[]; newest: number }

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : /(s|sh|ch|x)$/.test(one) ? 'es' : 's'}`

// Not pushed: only on this Mac, or with commits its copy on origin hasn't got. Never in a repo without origin, where
// nothing could be pushed.
export const unpushed = (b: Branch) => b.local && !b.noRemote && (!b.pushed || !!b.ahead)

// The repo's branches as the tab's groups. hidden: folders whose branch already has a card of its own (a subagent's
// copy), so a lone branch checked out there isn't listed twice.
export function groupsOf(stacks: RepoStacks, hidden: Set<string> = new Set()): BranchGroup[] {
  const shown = (b: Branch) => !b.worktree || !hidden.has(b.worktree)
  const cards: BranchGroup[] = [
    ...stacks.stacks.map((s) => ({ key: `stack:${s.key}`, kind: 'stack' as const, branches: s.branches, newest: s.newest })),
    ...stacks.singles.filter(shown).map((b) => ({ key: `branch:${b.name}`, kind: 'single' as const, branches: [b], newest: b.date })),
  ].sort((a, b) => b.newest - a.newest || a.key.localeCompare(b.key))
  // Lone branches past the first few fold into one card; stacks never do.
  const singles = cards.filter((c) => c.kind === 'single')
  const folded = singles.length > SINGLES_SHOWN ? new Set(singles.slice(SINGLES_SHOWN)) : new Set<BranchGroup>()
  const groups = cards.filter((c) => !folded.has(c))
  const quiet = (key: 'others' | 'local' | 'merged', branches: Branch[]) => {
    if (branches.length) groups.push({ key, kind: key, branches, newest: Math.max(...branches.map((b) => b.date)) })
  }
  quiet('others', [...folded].map((c) => c.branches[0]!))
  quiet('local', stacks.localOnly.filter(shown))
  // Only branches on this Mac: a merged branch left on origin is GitHub's to tidy, and nothing here would delete it.
  quiet('merged', stacks.merged.filter((b) => b.local && !b.worktree))
  return groups
}

// What a card is called. A stack and a lone branch by their newest work, in the words its commit (or, with gh, its pull
// request) gave it; the branch's name is for the hint and the pop-out. title: a pull request's title for a branch.
export function groupTitle(group: BranchGroup, title: (b: Branch) => string = (b) => b.subject || b.name): string {
  if (group.kind === 'others') return 'Other branches'
  if (group.kind === 'local') return 'Only on this Mac'
  if (group.kind === 'merged') return 'Already in main'
  return title(group.branches[0]!)
}

// A card's one status line, in plain words: how many branches (or commits), and what stands out.
export function groupStatus(group: BranchGroup, baseName = 'main'): string {
  const { branches } = group
  const notPushed = branches.filter(unpushed).length
  if (group.kind === 'local') return `${plural(branches.length, 'branch')} never pushed`
  if (group.kind === 'merged') return `${plural(branches.length, 'branch')}, safe to delete`
  if (group.kind === 'others') return plural(branches.length, 'branch')
  if (group.kind === 'single') {
    const b = branches[0]!
    return [`${plural(b.adds, 'commit')} ahead of ${baseName}`, ...(notPushed ? ['not pushed'] : [])].join(' · ')
  }
  return [plural(branches.length, 'branch'), ...(notPushed ? [`${notPushed} not pushed`] : [])].join(' · ')
}

// The card's hint: what the title leaves out. Its branches by name, top first, a few at most.
const HINT_BRANCHES = 6
export function groupHint(group: BranchGroup, opens?: string): string {
  const names = group.branches.slice(0, HINT_BRANCHES).map((b) => b.name)
  const more = group.branches.length - names.length
  const what =
    group.kind === 'stack'
      ? 'Branches that build on each other, newest on top'
      : group.kind === 'local'
        ? 'Branches on this Mac that were never pushed'
        : group.kind === 'merged'
          ? 'Branches whose work is already in the main branch'
          : group.kind === 'others'
            ? 'Older branches of their own, newest on top'
            : undefined
  return [what, ...names, ...(more > 0 ? [`and ${plural(more, 'more branch')}`] : []), opens].filter(Boolean).join('\n')
}

export type CardOptions = {
  // The default branch's short name, for "2 commits ahead of main".
  baseName?: string
  // A pull request's title for a branch, when gh found one.
  title?: (b: Branch) => string
  // Marks a card carries besides "you're here", such as failing checks.
  badges?: (group: BranchGroup) => NonNullable<Extract<ExtensionView, { type: 'section' }>['badges']>
  // Clicking the card: the action and the popup it opens. Without it the card is a plain block.
  open?: (group: BranchGroup) => { action: ExtensionAction; popup: string }
}

export const HERE_BADGE = { text: 'you’re here', tone: 'accent' as const, hint: 'This space’s folder is on it' }

// One group's card: its title, a mark when the space's folder is on one of its branches, and one status line.
export function groupCard(group: BranchGroup, options: CardOptions = {}): Extract<ExtensionView, { type: 'section' }> {
  const here = group.branches.some((b) => b.here)
  const badges = [...(here ? [HERE_BADGE] : []), ...(options.badges?.(group) ?? [])]
  const open = options.open?.(group)
  const opens = open ? (group.kind === 'stack' ? 'Click to open the stack' : 'Click to open') : undefined
  return {
    type: 'section',
    title: groupTitle(group, options.title),
    hint: groupHint(group, opens),
    ...(badges.length && { badges }),
    ...(open ?? { key: group.key }),
    children: [{ type: 'text', text: groupStatus(group, options.baseName), tone: 'muted', small: true }],
  }
}

// The tab's Branches part for one repo: one named group of its cards. Nothing at all when there's only main (or only
// the branch the card above already shows): the checkout's card says what there is, and an empty group is clutter.
// repo: the repo's name, given when the space has more than one.
export function branchesView(stacks: RepoStacks, options: CardOptions & { repo?: string; hidden?: Set<string> } = {}): ExtensionView[] {
  const groups = groupsOf(stacks, options.hidden)
  if (!groups.length) return []
  const cardOptions = { ...options, ...(stacks.baseName && { baseName: stacks.baseName }) }
  return [{ type: 'stack', group: options.repo ? `Branches in ${options.repo}` : 'Branches', children: groups.map((g) => groupCard(g, cardOptions)) }]
}

// The pop-out a card opens: the group's branches on the left, top first, and the chosen branch on the right.
export const STACKS = 'changes-stack'
// A side list of more branches than this shows the top three and the bottom one; the rest fold into one row.
export const FOLD_OVER = 6
const TOP_SHOWN = 3

// The side list's heading: what the group is and how many branches it holds.
export function sideHeading(group: BranchGroup, title?: (b: Branch) => string): string {
  const n = plural(group.branches.length, 'branch')
  if (group.kind === 'stack') return `Stack · ${n}`
  if (group.kind === 'single') return groupTitle(group, title)
  return `${groupTitle(group)} · ${group.branches.length}`
}

export type RowOptions = {
  title?: (b: Branch) => string
  // Marks a row carries besides where it stands, such as a pull request's number and checks.
  badges?: (b: Branch) => NonNullable<ExtensionListItem['badges']>
  // A row above the branches, such as a stack's Whole stack.
  lead?: ExtensionListItem
}

// A branch's row: its words as the label (whole, wrapping), its name quieter under it, and marks for where it stands.
// How much it adds is in the pane beside, so a row is two lines, not three.
export function branchRow(b: Branch, chosen: boolean, options: RowOptions = {}): ExtensionListItem {
  const badges: NonNullable<ExtensionListItem['badges']> = [
    ...(b.here ? [HERE_BADGE] : []),
    ...(unpushed(b) ? [{ text: 'not pushed', tone: 'muted' as const, hint: 'Has commits origin hasn’t got' }] : []),
    ...(options.badges?.(b) ?? []),
  ]
  return {
    key: b.name,
    label: options.title?.(b) ?? (b.subject || b.name),
    wrap: true,
    description: b.name,
    ...(badges.length && { badges }),
    selected: chosen,
    action: { name: 'stack-branch', value: b.name },
    hint: `${b.name}\nClick to see its commits, files and diff`,
  }
}

// The side list. A long run folds its middle into one row, unless the user opened it or the chosen branch is there.
export function branchSide(group: BranchGroup, chosen: string | undefined, opened: boolean, options: RowOptions = {}): ExtensionView {
  const { branches } = group
  const at = branches.findIndex((b) => b.name === chosen)
  const folds = !opened && branches.length > FOLD_OVER && (at < TOP_SHOWN || at === branches.length - 1)
  const row = (b: Branch) => branchRow(b, b.name === chosen, options)
  const hidden = branches.length - TOP_SHOWN - 1
  const items = folds
    ? [
        ...branches.slice(0, TOP_SHOWN).map(row),
        { key: 'more', label: `${plural(hidden, 'more branch')}`, action: { name: 'stack-more' }, hint: 'Show every branch of the stack' },
        row(branches.at(-1)!),
      ]
    : branches.map(row)
  if (options.lead) items.unshift(options.lead)
  return {
    type: 'stack',
    gap: 'normal',
    children: [
      { type: 'heading', text: sideHeading(group, options.title), hint: groupHint(group) },
      { type: 'list', label: 'Branches', items },
    ],
  }
}

// Where a branch stands, in one plain line: how much it adds and on what, and against origin.
export function standsText(b: Branch, stacks: Pick<RepoStacks, 'baseName'>): string {
  const on = b.parent ?? stacks.baseName ?? 'main'
  const words: string[] = [b.merged ? `Already in ${stacks.baseName ?? 'main'}` : `${plural(b.adds, 'commit')} ahead of ${on}`]
  if (!b.local) words.push('not on this Mac yet')
  // Without origin there's nowhere to push to, so nothing to say about it.
  else if (!b.pushed && !b.noRemote) words.push('not pushed')
  else if (b.pushed) {
    if (b.ahead) words.push(`${plural(b.ahead, 'commit')} not pushed`)
    if (b.behind) words.push(`${plural(b.behind, 'commit')} on origin not here yet`)
    if (!b.ahead && !b.behind) words.push('pushed, same as origin')
  }
  if (b.here) words.push('checked out here')
  else if (b.worktree) words.push(`open in ${basename(b.worktree)}`)
  return words.join(' · ')
}
