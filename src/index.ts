import { existsSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import type { ChatDetail, Extension, ExtensionHost, ExtensionStorage, ExtensionValues, ExtensionView } from '@kothar/extension-api'
import { cleanupCheckout, cleanupStrayWorktrees, cleanupSubagentCopies, createSweepMemo, newSweep } from './cleanup.ts'
import { repoFileOf } from './file-links.ts'
import { parseNumstat } from './numstat.ts'
import { gitDirsOf, mayChangeRefs, rareKeyOf, type RareCache } from './rare-reads.ts'
import { createBranchReads } from './branch-reads.ts'
import { createRemote, fetchButton, fetchNotice } from './remote.ts'
import { cachedStacks, settle, type StackCache } from './stacks.ts'
import { loadOrder } from './stack-order.ts'
import { fingerprints, loadReadAt, loadViewed, saveReadAt, saveViewed, staleTicks, viewKey } from './less-noise.ts'
import { git, isRepo, repoState, targetsOf, tryGit, watchedNames, type RepoState, type Run, type Target } from './repo-state.ts'
import { createGate, type Priority } from './gate.ts'
import { headBranchOf, stateSignature } from './ref-files.ts'
import { changedCount, keyOf, PANEL, plural, REVIEW, tabView, type RepoPart } from './viewer-tab.ts'
import { createViewerReview } from './viewer-review.ts'

// The Git tab is a viewer and commenter: one plain list of what there is to look at (the changes being made now in
// worktrees, the open pull requests, and branches with no pull request), each opening one review where the user reads
// the diffs, ticks files read and comments on lines; every waiting comment goes to the space's agent in one message.
// Pushing, committing and the rest the user asks of the agent in chat. The only thing that changes the repo is the
// cleanup of merged worktrees (cleanup.ts), a setting; the only thing that reaches the network is the Fetch the user
// clicks (remote.ts). Every git and gh call goes through the Machine (host.run).
//
// Where things are: this file wires the extension (its caches, live redraws, cleanup and the tab's reads). The tab's
// list is viewer-tab.ts; the review is viewer-review.ts. A folder's state is read in repo-state.ts, the branches in
// stacks.ts and a branch's own changes in branch-reads.ts.

// While a space's agents work, its tabs are drawn again at most this often after their shell commands, edits and turn
// ends (or, when reading what changed took longer, that long); and a repo's state, once read, is shared by every tab
// showing it for this long, unless git's files or an agent's work there say it changed.
export const LIVE_REFRESH_MS = 3000
// The subagent worktrees whose changes the tab reads at first, besides those still working: those waiting for review,
// then those kept. The rest are listed by name, and Show more reads this many more at a time. A space with a hundred
// worktrees would otherwise read every one of them, about ten git processes each, to draw a tab that shows a dozen.
export const DETAILS_FIRST = 12
export const DETAILS_MORE = 24
const STANDS_ORDER: Record<NonNullable<Target['stands']>, number> = { review: 0, working: 1, kept: 2 }
// Subagent worktrees in the order the tab lists them.
export const byStanding = (targets: Target[]) =>
  targets
    .map((t, i) => ({ t, i }))
    .sort((a, b) => STANDS_ORDER[a.t.stands ?? 'kept'] - STANDS_ORDER[b.t.stands ?? 'kept'] || a.i - b.i)
    .map(({ t }) => t)

// The extension's parts, as the tests import them.
export {
  checksOf,
  diffOf,
  errorText,
  FILES_MAX,
  isRepo,
  repoState,
  targetsOf,
  type PrStatus,
  type RepoState,
} from './repo-state.ts'
export { PANEL, REVIEW } from './viewer-tab.ts'
export { parseNumstat, type FileChange } from './numstat.ts'
export type { Group } from './review.ts'

// path → numstat line, and HEAD: enough to tell which files a turn touched.
type Snapshot = { head?: string; files: Map<string, string> }

async function snapshot(run: Run, path: string): Promise<Snapshot> {
  const head = await tryGit(run, path, ['rev-parse', 'HEAD'])
  const files = new Map<string, string>()
  const tracked = head ? await git(run, path, ['diff', '--numstat', '--no-renames', 'HEAD']).catch(() => '') : ''
  for (const f of parseNumstat(tracked)) files.set(f.path, `${f.added}/${f.removed}/${f.binary ?? ''}`)
  const untracked = await git(run, path, ['ls-files', '--others', '--exclude-standard']).catch(() => '')
  for (const file of untracked.split('\n').filter(Boolean)) files.set(file, 'new')
  return { ...(head && { head }), files }
}

async function changedSince(run: Run, path: string, before: Snapshot, after: Snapshot) {
  const changed = new Set<string>()
  if (before.head && after.head && before.head !== after.head) {
    const range = [before.head, after.head]
    const committed = await git(run, path, ['diff', '--name-only', '--no-renames', ...range]).catch(() => '')
    committed.split('\n').filter(Boolean).forEach((file) => changed.add(file))
  }
  for (const [file, line] of after.files) if (before.files.get(file) !== line) changed.add(file)
  for (const file of before.files.keys()) if (!after.files.has(file)) changed.add(file)
  return changed.size
}

export function noteText(counts: { branch: string; files: number }[]) {
  const changed = counts.filter((c) => c.files > 0)
  if (!changed.length) return undefined
  const [first, ...rest] = changed
  const others = rest.map((c) => `${c.files} on ${c.branch}`)
  return [`${plural(first!.files, 'file')} changed on ${first!.branch}`, ...others].join(', ')
}

// The tab's Show more under subagent worktrees listed by name only.
export const MORE_ACTION = 'more-worktrees'

export function createGitExtension(options: { now?: () => number } = {}): Extension {
  const now = options.now ?? Date.now
  const before = new Map<string, Map<string, Snapshot>>()
  const shownStates = new Map<string, RepoState[]>()
  const reuse = new Set<string>()
  // Per chat, its running shell commands and edits.
  const writing = new Map<string, Set<string>>()
  // Per space (keyed by liveKeyOf): when its tabs were last drawn for its agents' work, the redraw waiting if one is,
  // and the chats and repos it's for.
  // took: how long the last redraw's reads took, so the next waits at least that long. waiting: for reads under way.
  type Live = { at: number; timer?: ReturnType<typeof setTimeout>; chats: Set<string>; paths: Set<string>; took: number; passStart?: number; waiting?: boolean }
  const live = new Map<string, Live>()
  // Per repo, the state last read, keyed by readKeyOf: every chat and panel showing that repo draws from one read.
  // dirty: an agent's work there may have changed it since. signature: git's files the read depends on, as they were
  // (ref-files.ts), so a commit, a moved base or a Fetch is seen without asking git. names: the refs it watches.
  type Kept = { at: number; state: Promise<RepoState>; done: boolean; dirty: boolean; signature?: string; names: (string | undefined)[] }
  const reads = new Map<string, Kept>()
  // Reads that depend only on commits (repo-state.ts), shared by every repo.
  const commits = new Map<string, Promise<unknown>>()
  // At most a few git and gh processes at once across the extension, the most urgent first (gate.ts).
  const gate = createGate()
  const gated = (host: ExtensionHost, priority: Priority) => gate.gated(host, priority)
  // Per space (liveKeyOf), the reads under way, so a live redraw waits for the last to finish rather than overlap it.
  const inflight = new Map<string, Set<Promise<unknown>>>()
  // Per panel (keyOf), when a live redraw asked it to draw: that draw reads only what changed, not what's merely old.
  const liveDraws = new Map<string, number>()
  // Per chat, how many more subagent worktrees its tab reads than DETAILS_FIRST (Show more).
  const shownMore = new Map<string, number>()
  // Per repo and branch, the reads that rarely change (rare-reads.ts): kept until git's files change, Refresh, or an
  // agent's git or gh command in the repo ends.
  const rare: RareCache = new Map()
  // Per chat, its running shell commands that call git or gh.
  const gitting = new Map<string, Set<string>>()
  // Per repo folder, its branches as stacks, kept until a ref moves (stacks.ts): shared by every tab of every chat.
  const stackCache: StackCache = new Map()

  // What the user's last Fetch found: the remote's branches are in git's own refs, GitHub's pull requests here.
  const remote = createRemote(now)
  const knownPr = (host: ExtensionHost) => (path: string, branch: string) => remote.prOf(host, path, branch)

  // A branch's pull request, as of the last Fetch: never asks GitHub.
  const prFor = (host: ExtensionHost, path: string) => async (branch: string) => remote.prOf(host, path, branch)
  // Drops what's kept about a repo, so its next draw reads git again. What the last Fetch found stays.
  const forgetPath = (path: string) => {
    for (const key of reads.keys()) if (key.startsWith(`${path}\n`)) reads.delete(key)
  }
  // An agent's work may have changed the repo: its next draw reads it again, after any read under way.
  const markDirty = (path: string) => {
    for (const [key, kept] of reads) if (key.startsWith(`${path}\n`)) kept.dirty = true
  }
  // Refresh, a removed checkout: everything kept about the chat's repos goes, the reads that rarely change too.
  const forget = (host: ExtensionHost, chatId: string) => {
    for (const target of targetsOf(host, chatId)) {
      forgetPath(target.path)
      forgetRare(target.path)
      stackCache.delete(target.path)
    }
  }
  const forgetRare = (path: string) => {
    for (const key of rare.keys()) if (key.startsWith(rareKeyOf(path, ''))) rare.delete(key)
    // And what its repo's worktrees share (the default branch, the remotes).
    const common = gitDirsOf(path)?.common
    if (common) rare.delete(`repo\n${common}`)
  }
  const readKeyOf = (target: Target, whitespace: boolean) => `${target.path}\n${target.checkout?.from ?? ''}\n${target.checkout?.countFrom ?? ''}\n${whitespace}`
  // A repo's state for a panel: the one read lately if there is one, else a new read the next panel shares. Each panel
  // gets its own copy (it marks Read ticks on it), with its own target, whose label and hint are per chat. A kept read
  // goes when an agent's work marked it, when git's files say a ref it depends on moved, or, outside a live redraw,
  // after LIVE_REFRESH_MS. A repo is never read twice at once: a new read waits for the one under way.
  const readRepo = (host: ExtensionHost, target: Target, whitespace: boolean, options: { live?: boolean; space?: string } = {}): Promise<RepoState> => {
    const key = readKeyOf(target, whitespace)
    const kept = reads.get(key)
    const fresh =
      kept &&
      !kept.dirty &&
      (options.live || now() - kept.at < LIVE_REFRESH_MS) &&
      (!kept.done || kept.signature === stateSignature(target.path, kept.names))
    let entry = kept
    if (!fresh) {
      const names = kept?.names ?? [target.checkout?.branch, target.checkout?.from]
      // Taken before the read, so a ref that moves while it runs shows as a change next time.
      const signature = stateSignature(target.path, names)
      const next: Kept = { at: now(), done: false, dirty: false, names, ...(signature !== undefined && { signature }), state: Promise.resolve(undefined as never) }
      const start = () => repoState(host.run, target, prFor(host, target.path), { whitespace, rare, commits })
      next.state = (kept && !kept.done ? kept.state.catch(() => undefined).then(start) : start()).then((state) => {
        next.done = true
        const watched = watchedNames(state)
        if (watched.join('\n') !== names.join('\n')) {
          next.names = watched
          const now = stateSignature(target.path, watched)
          if (now === undefined) delete next.signature
          else next.signature = now
        }
        return state
      })
      reads.set(key, next)
      if (options.space !== undefined) track(options.space, next.state)
      entry = next
    }
    return entry!.state.then(({ target: _, ...state }) => ({ ...structuredClone(state), target }))
  }
  const track = (space: string, read: Promise<unknown>) => {
    const running = inflight.get(space) ?? new Set()
    inflight.set(space, running)
    running.add(read)
    void read
      .catch(() => undefined)
      .finally(() => {
        running.delete(read)
        if (running.size) return
        inflight.delete(space)
        const last = live.get(space)
        if (last?.passStart !== undefined) {
          last.took = Math.min(60_000, now() - last.passStart)
          delete last.passStart
        }
      })
  }
  // Removes the space's checkouts whose branch is merged, once nothing in the space runs. One sweep a space at a time;
  // asked while one runs (a Fetch just after a turn's end), it sweeps once more after, with what the Fetch found.
  const sweeps = new Map<string, Promise<void>>()
  const queued = new Map<string, Promise<void>>()
  const repoSweeps = new Map<string, Promise<unknown>>()
  // What earlier sweeps found, so one after a turn that moved no ref asks no git (cleanup.ts).
  const sweepMemo = createSweepMemo()
  const sweep = (host: ExtensionHost, chat: ChatDetail): Promise<void> => {
    const space = host.space(chat.id) ?? (chat.parentId === undefined ? undefined : host.space(chat.parentId))
    if (!space) return Promise.resolve()
    const running = sweeps.get(space.id)
    if (running) {
      const next =
        queued.get(space.id) ??
        running
          .catch(() => {})
          .then(() => {
            queued.delete(space.id)
            return sweep(host, chat)
          })
      queued.set(space.id, next)
      return next
    }
    const swept = sweepSpace(host, space.id).finally(() => sweeps.delete(space.id))
    sweeps.set(space.id, swept)
    return swept
  }
  // The ignored files that went with a removed worktree, named, so nothing goes unsaid (a .env keeps it instead).
  const wentWith = (ignored: string[] | undefined) => {
    if (!ignored?.length) return ''
    const named = ignored.slice(0, 3).join(', ')
    return `. Its ignored files went with it: ${named}${ignored.length > 3 ? ` and ${ignored.length - 3} more` : ''}`
  }
  const sweepSpace = async (host: ExtensionHost, spaceId: string) => {
    const space = host.space(spaceId)
    if (!space) return
    const idle = () => host.chats().every((c) => (c.id !== space.id && c.parentId !== space.id) || c.status === 'idle')
    if (!idle()) return
    const pass = newSweep(sweepMemo)
    for (const checkout of space.checkouts) {
      if (!existsSync(checkout.path)) continue
      // One checkout git won't remove doesn't stop the others, or the turn's hook.
      const result = await cleanupCheckout(host.run, checkout, space.workDir, idle, knownPr(host), pass).catch(() => undefined)
      if (!result?.removed) continue
      const where = space.checkouts.length > 1 ? ` in ${basename(checkout.folder)}` : ''
      const kept = result.branchKept ? `; its branch ${result.branch} stays, since git wouldn’t delete it` : ''
      const text = `Removed the worktree of ${result.branch}${where}: ${result.reason}${kept}${wentWith(result.ignored)}`
      if (host.chat(space.id)) host.note(space.id, text, { panel: PANEL })
      forget(host, space.id)
      host.refresh(space.id)
    }
    // Subagents' copies whose branch was merged outside Kothar (on GitHub, say): done, clean, and merged.
    for (const copy of await cleanupSubagentCopies(host.run, space, idle, knownPr(host), pass).catch(() => [])) {
      const kept = copy.branchKept ? `; its branch ${copy.branch} stays, since git wouldn’t delete it` : ''
      if (host.chat(space.id)) host.note(space.id, `Removed a subagent’s worktree of ${copy.branch}: ${copy.reason}${kept}${wentWith(copy.ignored)}`, { panel: PANEL })
      forgetPath(copy.path)
      forgetRare(copy.path)
      remote.forget([copy.path])
      host.refresh(space.id)
    }
    // Other worktrees in the work folder, one repo at a time across spaces, since they share its worktree list.
    await Promise.all(
      [...new Set(space.checkouts.map((c) => c.folder))].map((folder) => {
        const one = { ...space, checkouts: space.checkouts.filter((c) => c.folder === folder) }
        const swept = (repoSweeps.get(folder) ?? Promise.resolve())
          .then(() => cleanupStrayWorktrees(host.run, one, idle, pass))
          .catch(() => [])
          .finally(() => repoSweeps.get(folder) === swept && repoSweeps.delete(folder))
        repoSweeps.set(folder, swept)
        return swept
      }),
    )
  }
  const cleansUp = (values: ExtensionValues) => values.cleanup === true

  // A space's lead and its subagents share one live redraw: eight subagents working in one folder read it once, not
  // eight times, and draw the lead's tab once, not once each.
  const liveKeyOf = (host: ExtensionHost, chat: ChatDetail) => host.space(chat.id)?.id ?? chat.parentId ?? chat.id
  // The repos a chat's own work can change: a subagent's own worktrees, else the space's own folders and checkouts,
  // never every subagent's worktree. A ref it moves that others depend on (a commit to their base, a fetch) shows in
  // theirs by git's files (readRepo's signature), without reading them all again.
  const ownTargets = (host: ExtensionHost, chat: ChatDetail) => {
    const targets = targetsOf(host, chat.id)
    const ownCopy = (host.space(chat.id)?.workerCheckouts ?? []).some((c) => c.worker === chat.id)
    return ownCopy ? targets : targets.filter((t) => !t.stands)
  }
  // An agent's commit, edit or turn end shows in its own tab and its space's, also during a long turn: drawn at once,
  // then at most every LIVE_REFRESH_MS for the whole space (longer when reading took longer), never while the last
  // redraw's reads still run, with the last one always drawn. Only the repos it may have changed are read again, once,
  // for every tab showing them; GitHub isn't asked (only Fetch does). host.refresh draws only tabs that are open.
  const changed = (host: ExtensionHost, chat: ChatDetail) => {
    const key = liveKeyOf(host, chat)
    const last = live.get(key) ?? { at: -Infinity, chats: new Set<string>(), paths: new Set<string>(), took: 0 }
    live.set(key, last)
    last.chats.add(chat.id)
    if (chat.parentId) last.chats.add(chat.parentId)
    for (const target of ownTargets(host, chat)) last.paths.add(target.path)
    schedule(host, key, last)
  }
  const schedule = (host: ExtensionHost, key: string, last: Live) => {
    if (last.timer || last.waiting || (!last.chats.size && !last.paths.size)) return
    const running = inflight.get(key)
    if (running?.size) {
      last.waiting = true
      void Promise.allSettled([...running]).then(() => {
        last.waiting = false
        if (live.get(key) === last) schedule(host, key, last)
      })
      return
    }
    const draw = () => {
      delete last.timer
      last.at = now()
      last.passStart = last.at
      const { chats, paths } = last
      last.chats = new Set()
      last.paths = new Set()
      for (const path of paths) markDirty(path)
      for (const id of chats) {
        if (!host.chat(id)) continue
        for (const panel of [PANEL, REVIEW]) liveDraws.set(keyOf(id, panel), last.at)
        host.refresh(id)
      }
    }
    const wait = last.at + Math.max(LIVE_REFRESH_MS, last.took) - now()
    if (wait <= 0) draw()
    else last.timer = setTimeout(draw, wait)
  }
  const stopLive = () => {
    for (const last of live.values()) clearTimeout(last.timer)
    live.clear()
    liveDraws.clear()
    writing.clear()
    gitting.clear()
  }


  const hidesWhitespace = (host: ExtensionHost, chatId: string) => host.spaceValues(chatId).hideWhitespace === true

  // The chat's targets in the order its panels list them: its own folders, then subagents' worktrees by standing.
  const orderedTargets = (host: ExtensionHost, chatId: string) => {
    const targets = targetsOf(host, chatId)
    return [...targets.filter((t) => !t.stands), ...byStanding(targets.filter((t) => t.stands))]
  }
  // The targets a chat's panels read from git: its own folders, every subagent worktree still working (few, and the ones
  // changing), the first DETAILS_FIRST of the rest (more after Show more), and open: the one its pop-out has open.
  const readTargets = (chatId: string, targets: Target[], open?: string) => {
    const theirs = targets.filter((t) => t.stands && t.stands !== 'working')
    const limit = DETAILS_FIRST + (shownMore.get(chatId) ?? 0)
    const read = new Set(targets.filter((t) => !t.stands || t.stands === 'working').map((t) => t.path))
    for (const t of theirs.slice(0, limit)) read.add(t.path)
    if (open !== undefined) read.add(open)
    return read
  }
  // What a panel shows: every repo's state, kept from its last draw after a click that changes only what's shown. The
  // worktrees it doesn't read are listed by name (unread). open: the worktree its pop-out has open, always read.
  const panelState = async (host: ExtensionHost, chat: ChatDetail, panel: string, open?: string, mark = true) => {
    const key = keyOf(chat.id, panel)
    const targets = orderedTargets(host, chat.id)
    const whitespace = hidesWhitespace(host, chat.id)
    const kept = reuse.delete(key) ? shownStates.get(key) : undefined
    const same = kept?.length === targets.length && kept.every((s, i) => s.target.path === targets[i]!.path && !(s.unread && s.target.path === open))
    const liveAt = liveDraws.get(key)
    liveDraws.delete(key)
    const live = liveAt !== undefined && now() - liveAt < LIVE_REFRESH_MS
    const space = liveKeyOf(host, chat)
    const read = readTargets(chat.id, targets, open)
    const states =
      kept && same
        ? kept
        : await Promise.all(targets.map((t) => (read.has(t.path) ? readRepo(host, t, whitespace, { live, space }) : Promise.resolve<RepoState>({ target: t, committed: [], uncommitted: [], unread: true }))))
    shownStates.set(key, states)
    if (!mark) return { states, whitespace }
    const storage = storageOf(host, chat.id)
    const viewed = storage ? loadViewed(storage) : {}
    const readAt = storage ? loadReadAt(storage) : {}
    for (const state of states)
      [...state.uncommitted, ...state.committed].forEach((f) => {
        delete f.viewed
        delete f.readAt
      })
    // Ticks on a worktree not read this time stay as they are.
    const known = states.filter((s) => !s.unread)
    if (storage && (Object.keys(viewed).length || Object.keys(readAt).length)) await markViewed(host, storage, viewed, readAt, known)
    return { states, whitespace }
  }

  // Marks the files the user ticked viewed, and drops the ticks of files that changed since or left the list. A tick that
  // goes because its file changed leaves the blob it was read at (readAt), so the review can show only what's new.
  const markViewed = async (host: ExtensionHost, storage: ExtensionStorage, viewed: Record<string, string>, readAt: Record<string, string>, states: RepoState[]) => {
    const listed = new Set(
      states.flatMap((s) => (['uncommitted', 'committed'] as const).flatMap((g) => s[g].map((f) => viewKey(s.target.path, g, f.path)))),
    )
    const repos = new Set(states.map((s) => s.target.path))
    const gone = staleTicks(viewed, repos, listed)
    for (const id of gone) delete viewed[id]
    const goneReads = staleTicks(readAt, repos, listed)
    for (const id of goneReads) delete readAt[id]
    let dropped = gone.length > 0
    let readsChanged = goneReads.length > 0
    for (const state of states) {
      for (const group of ['uncommitted', 'committed'] as const) {
        const ticked = state[group].filter((f) => viewed[viewKey(state.target.path, group, f.path)] !== undefined)
        if (!ticked.length) continue
        const now = await fingerprints(host.run, state.target.path, group, ticked.map((f) => f.path)).catch(() => new Map<string, string>())
        for (const f of ticked) {
          const id = viewKey(state.target.path, group, f.path)
          if (now.get(f.path) === viewed[id]) f.viewed = true
          else {
            if (viewed[id] !== 'gone' && now.get(f.path) !== 'gone') {
              readAt[id] = viewed[id]!
              readsChanged = true
            }
            delete viewed[id]
            dropped = true
          }
        }
      }
      for (const group of ['uncommitted', 'committed'] as const)
        for (const f of state[group]) {
          const at = !f.viewed ? readAt[viewKey(state.target.path, group, f.path)] : undefined
          if (at) f.readAt = at
        }
    }
    if (dropped) saveViewed(storage, viewed)
    if (readsChanged) saveReadAt(storage, readAt)
  }

  // Comments live in the space's folder, so the space and its workers' tabs share them.
  const storageOf = (host: ExtensionHost, chatId: string) => {
    const space = host.space(chatId)
    return space ? host.chatStorage(space.id) : undefined
  }
  // Draws both panels of every chat in the space again: a comment shows in the tab and the pop-out, the space's and its
  // workers'.
  const spaceChats = (host: ExtensionHost, chatId: string) => {
    const space = host.space(chatId)
    return new Set([chatId, ...(space ? [space.id] : []), ...host.chats().filter((c) => space && c.parentId === space.id).map((c) => c.id)])
  }
  const redrawSpace = (host: ExtensionHost, chatId: string) => {
    for (const id of spaceChats(host, chatId)) {
      for (const panel of [PANEL, REVIEW]) reuse.add(keyOf(id, panel))
      if (host.chat(id)) host.refresh(id)
    }
  }

  const forgetRepo = (path: string) => {
    stackCache.delete(path)
    forgetPath(path)
    forgetRare(path)
  }
  const branchReads = createBranchReads()
  // A repo's branches as stacks, in the order once declared; squash checks the read leaves pending run in the
  // background (local git only), and the chat draws again once they know.
  const stacksOf = (host: ExtensionHost, chatId: string, repo: string) =>
    cachedStacks(host.run, repo, stackCache, loadOrder(host.storage, repo)).then((stacks) => {
      if (stacks.pending.length)
        void settle(host.run, repo, stacks).then((learned) => {
          if (!learned) return
          try {
            host.refresh(chatId)
          } catch {
            // The chat or the extension went meanwhile.
          }
        })
      return stacks
    })
  // A worktree for the review, read as the tab reads it (shared), with its Read ticks marked.
  const readWorktree = async (host: ExtensionHost, chat: ChatDetail, path: string) => {
    const target = orderedTargets(host, chat.id).find((t) => t.path === path)
    if (!target || !isRepo(target.path)) return undefined
    const key = keyOf(chat.id, REVIEW)
    const liveAt = liveDraws.get(key)
    liveDraws.delete(key)
    const live = liveAt !== undefined && now() - liveAt < LIVE_REFRESH_MS
    const state = await readRepo(host, target, hidesWhitespace(host, chat.id), { live, space: liveKeyOf(host, chat) })
    const storage = storageOf(host, chat.id)
    if (storage) await markViewed(host, storage, loadViewed(storage), loadReadAt(storage), [state])
    return state
  }
  const review = createViewerReview({
    branchReads,
    readWorktree,
    stacksOf,
    prsOf: (host, repo) => remote.openPrs(host, repo),
    targets: (host, chatId) => targetsOf(host, chatId),
    storageOf,
    hidesWhitespace,
    redrawSpace,
    redraw: (host, chatId) => {
      reuse.add(keyOf(chatId, PANEL))
      host.refresh(chatId)
    },
    forget: (host, chatId) => forget(host, chatId),
    now,
  })
  // The tab is for spaces with a repo, and stays while comments are waiting there, so they can be sent or deleted.
  const hasTab = (host: ExtensionHost, chat: ChatDetail) => chat.keepsContext && (targetsOf(host, chat.id).length > 0 || review.waiting(host, chat.id).length > 0)
  // Per chat, what its tab has typed in its search box, how many more pages each part shows, and its folds.
  const tabs = new Map<string, { query?: string; more: Record<string, number>; folds: Record<string, boolean> }>()
  const tabOf = (chatId: string) => {
    const found = tabs.get(chatId) ?? { more: {}, folds: {} }
    tabs.set(chatId, found)
    return found
  }

  // The Fetch button: git fetch and gh for every repo the chat's tab shows, the only time the extension reaches past this
  // computer. The tab reads Fetching… meanwhile; then everything is read again from git, and with cleanup on, merged
  // worktrees go now rather than at the next turn's end.
  const fetchNow = async (host: ExtensionHost, chat: ChatDetail, values: ExtensionValues) => {
    const targets = targetsOf(host, chat.id).filter((t) => existsSync(t.path))
    if (!targets.length) return
    // Each worktree's branch from its HEAD file, without a git process each; git only when the file can't say.
    const branchOf = async (path: string) => {
      const fromFile = headBranchOf(path)
      return fromFile === undefined ? tryGit(host.run, path, ['symbolic-ref', '--quiet', '--short', 'HEAD']) : (fromFile ?? undefined)
    }
    const done = remote.fetchAll(host, chat.id, targets, branchOf)
    redrawSpace(host, chat.id)
    await done
    for (const t of targets) forgetRepo(t.path)
    if (cleansUp(values)) await sweep(host, chat)
    for (const id of spaceChats(host, chat.id)) if (host.chat(id)) host.refresh(id)
  }

  return {
    id: 'git',
    name: 'Git',
    summary: 'Look at changes and pull requests, and comment on them',
    docs: 'https://kothar.sh/docs/extensions/git/',
    description:
      'A Git tab for spaces with git folders: the changes being made now in worktrees, the open pull requests and the ' +
      'branches with none, each opening a review of its diffs. Tick files read (one that changes later shows only ' +
      'what’s new), comment on lines and send every comment to the agent in one message. Anything else, such as ' +
      'committing or pushing, you ask the agent in chat. Only the Fetch you click reaches GitHub.',
    enabledByDefault: true,
    settings: [
      {
        key: 'cleanup',
        label: 'Remove merged worktrees',
        description:
          'Deletes a space’s worktree and its local branch once merged; never one with uncommitted changes. After a ' +
          'turn or a Fetch, a worktree goes once its branch’s pull request is merged, or the branch is merged into the ' +
          'default branch and deleted on the remote, as of your last Fetch: it never asks GitHub or the remote by ' +
          'itself. Never your own folder or one in use by a running chat. The next message ' +
          'makes a fresh worktree. Other worktrees an agent made in the space’s work folder go too, once their branch ' +
          'is merged and deleted on the remote, and so does a finished subagent’s own worktree once its pull request is merged.',
        type: 'boolean',
        default: true,
      },
    ],
    spaceSettings: [
      {
        key: 'hideWhitespace',
        label: 'Hide whitespace changes',
        description: 'Diffs in the Git tab leave out lines whose only change is whitespace, as git diff -w does.',
        type: 'boolean',
        default: false,
      },
    ],
    panels: [
      {
        id: PANEL,
        title: 'Git',
        icon: 'diff',
        shown: (chat, { host }) => hasTab(host, chat),
        async render(chat, context) {
          const host = gated(context.host, 'soon')
          const { states } = await panelState(host, chat, PANEL, undefined, false)
          const tab = tabOf(chat.id)
          const read = states.filter((s) => !s.unread)
          // Changes being made now: worktrees with changes, a stopped merge, or one git can't read.
          const worktrees = read.filter((s) => changedCount(s) > 0 || s.stopped || s.error)
          // The space's own repos, once each: their pull requests and branches.
          const own = new Map<string, Target>()
          for (const s of states) if (!s.target.stands && !s.error && !own.has(s.target.folder)) own.set(s.target.folder, s.target)
          // Branches a worktree has out are listed as that worktree, not again.
          const inWorktrees = new Set(states.map((s) => (s.unread ? s.target.checkout?.branch : s.branch)).filter((b): b is string => !!b))
          const several = own.size > 1
          const repos: RepoPart[] = await Promise.all(
            [...own.values()].map(async (t) => {
              const stacks = await stacksOf(host, chat.id, t.path).catch(() => undefined)
              const prs = remote.openPrs(host, t.path)
              return { path: t.path, name: several ? basename(t.folder) : basename(t.folder), ...(stacks && { stacks }), ...(prs && { prs }), inWorktrees }
            }),
          )
          const comments = review.waiting(host, chat.id)
          const at = remote.fetchedAt(host, [...own.values()].map((t) => t.path))
          const sent = review.sentOf(host, chat.id)
          const send: ExtensionView[] = comments.length
            ? [{ type: 'button', label: `Send ${plural(comments.length, 'comment')}`, variant: 'primary', action: { name: 'send' }, hint: 'In one message to the space’s agent' }]
            : []
          return {
            type: 'stack',
            gap: 'loose',
            // Send (once there are comments), Fetch and Refresh are about the whole tab: on its title line.
            header: [
              ...(send as Extract<ExtensionView, { type: 'button' }>[]),
              fetchButton({ fetching: remote.fetching(chat.id), ...(at !== undefined && { at }), now: now() }),
              { type: 'button', label: 'Read git again', icon: 'refresh', variant: 'ghost', action: { name: 'refresh' }, hint: 'Only this computer’s git; Fetch asks GitHub' },
            ],
            children: [
              ...fetchNotice(remote.errorOf(chat.id)),
              ...review.undoNotice(host, chat.id),
              ...tabView(
                {
                  worktrees,
                  unread: states.filter((s) => s.unread).length,
                  repos,
                  comments,
                  now: now(),
                  ...(at !== undefined && { fetchedAt: at }),
                  ...(tab.query && { query: tab.query }),
                  more: tab.more,
                  folds: tab.folds,
                  ...(sent && !comments.length && { sent }),
                },
                REVIEW,
              ),
            ],
          }
        },
        async onAction(action, chat, given) {
          const context = { ...given, host: gated(given.host, 'now') }
          const tab = tabOf(chat.id)
          const keep = () => {
            reuse.add(keyOf(chat.id, PANEL))
          }
          if (action.name === MORE_ACTION) {
            shownMore.set(chat.id, (shownMore.get(chat.id) ?? 0) + DETAILS_MORE)
            return
          }
          if (action.name === 'more' && typeof action.value === 'string') {
            tab.more[action.value] = (tab.more[action.value] ?? 0) + 1
            return keep()
          }
          if (action.name === 'search' && typeof action.value === 'string') {
            if (action.value.trim()) tab.query = action.value
            else delete tab.query
            return keep()
          }
          if (action.name === 'fold') {
            const { key, open } = (action.value ?? {}) as { key?: unknown; open?: unknown }
            if (typeof key === 'string' && typeof open === 'boolean') tab.folds[key] = open
            return keep()
          }
          if (action.name === 'fetch') return fetchNow(context.host, chat, context.values)
          if (action.name === 'refresh') {
            forget(context.host, chat.id)
            if (cleansUp(context.values)) await sweep(context.host, chat)
            return
          }
          await review.onAction(action, chat, context.host)
        },
      },
      {
        id: REVIEW,
        title: 'Git',
        icon: 'diff',
        placement: 'popup',
        shown: (chat, { host }) => hasTab(host, chat),
        render: (chat, { host }) => review.render(gated(host, 'now'), chat),
        async onAction(action, chat, given) {
          await review.onAction(action, chat, gated(given.host, 'now'))
        },
      },
    ],
    fileOpener: {
      label: 'Open in Git',
      panel: REVIEW,
      shown: (chat, { host }) => chat.keepsContext && targetsOf(host, chat.id).length > 0,
      // A file in one of the chat's repos opens there: its checkout's review on Files at its diff if it changed, else
      // the file as it is. Anything else, a folder included, goes to the editor.
      async open(file, chat, context) {
        const host = gated(context.host, 'now')
        const targets = targetsOf(host, chat.id)
        const at = repoFileOf(file.path, targets.map((t) => t.path))
        const target = at && targets.find((t) => t.path === at.path)
        if (!at || !target || !isRepo(target.path) || statSync(file.path).isDirectory()) return false
        const state = await repoState(host.run, target, prFor(host, target.path), { whitespace: hidesWhitespace(host, chat.id), rare, commits })
        const group = (['uncommitted', 'committed'] as const).find((g) => state[g].some((f) => f.path === at.file))
        review.openLink(chat.id, at, group, file.line)
        return true
      },
    },
    async onTurnStarted({ chat }, context) {
      if (!chat.keepsContext || chat.worker) return
      const host = gated(context.host, 'later')
      const shots = new Map<string, Snapshot>()
      // The space's own folders: what its subagents change in their worktrees is theirs, not this turn's.
      for (const target of ownTargets(host, chat)) shots.set(target.path, await snapshot(host.run, target.path))
      before.set(chat.id, shots)
    },
    onEvent(chat, event, { host }) {
      if (!chat.keepsContext) return
      if (event.type === 'tool.started' && (event.kind === 'shell' || event.kind === 'edit')) {
        const ids = writing.get(chat.id) ?? new Set()
        writing.set(chat.id, ids.add(event.toolId))
        // git or gh may move a branch, add a remote or set an upstream; the reads that rarely change are read again.
        if (event.kind === 'shell' && mayChangeRefs(`${event.summary}\n${JSON.stringify(event.input ?? '')}`)) {
          const git = gitting.get(chat.id) ?? new Set()
          gitting.set(chat.id, git.add(event.toolId))
        }
      } else if (event.type === 'tool.completed' && writing.get(chat.id)?.delete(event.toolId)) {
        if (gitting.get(chat.id)?.delete(event.toolId)) for (const target of ownTargets(host, chat)) forgetRare(target.path)
        changed(host, chat)
      }
    },
    async onTurnCompleted({ chat }, context) {
      if (!chat.keepsContext) return
      const { values } = context
      const host = gated(context.host, 'later')
      writing.delete(chat.id)
      gitting.delete(chat.id)
      const shots = before.get(chat.id)
      before.delete(chat.id)
      if (!chat.worker && shots) {
        const counts: { branch: string; files: number }[] = []
        for (const target of ownTargets(host, chat)) {
          const after = await snapshot(host.run, target.path)
          // A checkout made during the turn started clean, from its folder's last commit.
          const head = shots.get(target.folder)?.head
          const start = shots.get(target.path) ?? { ...(head && { head }), files: new Map() }
          const files = await changedSince(host.run, target.path, start, after)
          const current = await tryGit(host.run, target.path, ['rev-parse', '--abbrev-ref', 'HEAD'])
          counts.push({ branch: current ?? target.checkout?.branch ?? basename(target.folder), files })
        }
        const text = noteText(counts)
        if (text && host.chat(chat.id)) host.note(chat.id, text, { panel: PANEL })
      }
      // Its tab and its space's show the turn's work, read from git, within LIVE_REFRESH_MS of the space's last redraw.
      // A removed chat's draws only its space's. The cleanup after it goes by what's already here: no fetch, no gh.
      changed(host, chat)
      if (cleansUp(values)) await sweep(host, chat)
    },
    onChatRemoved(chat) {
      const keys = [PANEL, REVIEW].map((panel) => keyOf(chat.id, panel))
      for (const key of keys) {
        shownStates.delete(key)
        reuse.delete(key)
        liveDraws.delete(key)
      }
      shownMore.delete(chat.id)
      review.forgetChat(chat.id)
      tabs.delete(chat.id)
      before.delete(chat.id)
      writing.delete(chat.id)
      gitting.delete(chat.id)
    },
    // The core removes a deleted space's checkouts; what's cached about them goes too.
    onSpaceRemoved(space) {
      for (const { path } of space.checkouts) {
        forgetPath(path)
        forgetRare(path)
      }
      remote.forget(space.checkouts.map((c) => c.path))
    },
    onStop() {
      stopLive()
    },
  }
}

export default createGitExtension()
