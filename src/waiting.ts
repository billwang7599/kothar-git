// Where each saved comment stands now. A comment names the folder its diff was read in, and that folder can change under
// it: the chat moves from the user's folder into its own worktree at its first message, and a worktree is removed once
// its work is merged. The comment is still the user's, so none is ever left out: it follows its repo when it can, and
// otherwise says plainly that its worktree is gone. The saved file isn't changed by any of this.
import { existsSync } from 'node:fs'
import type { SpaceDetail } from '@kothar/extension-api'
import type { Target } from './repo-state.ts'
import type { ReviewComment } from './review.ts'
import { worktreeTitle } from './viewer-tab.ts'

// path: where it belongs now (its repo's folder may have moved). where: that, in words, for a list of comments.
// movedFrom: the folder it was written in, when the space has its own worktree of it since. gone: its worktree or folder
// was removed, or is there but no longer part of the space ('left').
export type Waiting = ReviewComment & { where: string; movedFrom?: string; gone?: 'removed' | 'left' }

// The user's folder a worktree is of: as saved with a comment, else as the space's records say, else the path itself.
export const folderOf = (path: string, space: Pick<SpaceDetail, 'checkouts' | 'workerCheckouts'>, saved?: string) =>
  saved ?? [...space.checkouts, ...(space.workerCheckouts ?? [])].find((c) => c.path === path)?.folder ?? path

// The space's own copy of a repo as it is now: its worktree, or the user's folder itself.
export const repoNow = (path: string, targets: Target[], space: SpaceDetail, saved?: string) =>
  targets.find((t) => t.path === path) ?? targets.find((t) => !t.stands && t.folder === folderOf(path, space, saved))

export function placeComments(comments: ReviewComment[], targets: Target[], space: SpaceDetail): Waiting[] {
  return comments.map((c): Waiting => {
    const gone = existsSync(c.path) ? ('left' as const) : ('removed' as const)
    if (c.branch !== undefined) {
      const repo = repoNow(c.path, targets, space, c.folder)
      return repo ? { ...c, path: repo.path, where: `On branch ${c.branch}` } : { ...c, gone, where: `On branch ${c.branch}, in a repo that isn’t in this space any more` }
    }
    const here = targets.find((t) => t.path === c.path)
    if (here) return { ...c, where: worktreeTitle(here, false) }
    const moved = targets.find((t) => !t.stands && t.checkout && t.folder === c.path)
    if (moved) return { ...c, path: moved.path, movedFrom: c.path, where: 'Written in your folder, before this space had its own worktree' }
    if (gone === 'left') return { ...c, gone, where: 'Its folder isn’t part of this space any more' }
    return { ...c, gone, where: c.worker ? `The worktree of “${c.worker}” is gone` : 'Its worktree is gone' }
  })
}
