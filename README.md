# Kothar Git

The Git extension for [Kothar](https://github.com/billwang7599/kothar), a desktop app for running coding agents.

Look at the changes in your worktrees and pull requests, and comment on lines for the agent. The Git tab only shows
and comments: to commit, push, merge or clean up, ask the agent in the chat.

- **One list in the Git tab,** each row named by what it is, never by a branch name:
  - **Changes being made now:** worktrees with changes, yours and each subagent's, named by the subagent's task, with
    whether it's still working or waiting for you, and how much changed ("2 files · +10 −0 · partly committed").
  - **Pull requests:** one row each, by its title and number, newest first, as of your last Fetch ("#42 · Stacked on
    #41 · 3 days ago"), marked when its checks fail. The heading counts pull requests only.
  - **Not on GitHub yet** (or **No pull request yet** when some are pushed): branches with no pull request, folded, with
    their own count.
  - Long lists show a page at a time with **Show more**, and a search box finds titles, numbers and branch names. A
    review of more than 200 files does too.
- **One review for all of them:** a row opens straight on its files and diffs. The top says what it is, what it's
  compared with ("Compared with #41, the pull request below it in its stack. Only this pull request’s own changes
  show"), its size, and whether it's on GitHub or only on this computer. **By commit** shows the same changes a commit at a
  time.
- **Comment on lines:** click a line in a diff (Shift-click a second for a range), type, save. Comments show under their
  lines, with Edit and Delete. Beside the files, **N comments waiting** and **Send** give every comment to the agent in
  one message; then it says they went. A comment is kept on the exact lines you saw, quoted, even if the file changed
  while you typed; if that line says something else later, the comment moves above the diff with the words it was
  written on. Unsent comments are kept on your computer, through closing the review, switching items, a restart, the
  space moving into its own worktree and a worktree being removed. Ones whose changes are gone are listed at the top of
  the tab under **Other comments waiting**, and Send includes them.
- **Only what's new since you read it:** **Mark as read** folds a file away; if it changes afterwards (say, the agent's
  fix), it opens again showing only that change, marked "changed since you read it", with the whole change one click
  away. This works for pull requests and branches too. **Hide whitespace-only changes** and next/previous file keys
  (Alt+J, Alt+K) are in the files' **⋯**.
- **A stopped merge says so:** a merge, rebase, cherry-pick or revert that stopped on conflicts shows as a line at the
  top of the review, with its files marked. Ask the agent in the chat to finish or undo it.
- **Fetch, only when you ask:** the tab's Fetch button runs `git fetch --prune` and asks GitHub (through `gh`) about pull
  requests. Nothing else in the extension reaches past your computer: drawing the tab, a turn ending, the cleanup and
  **Read git again** read only local git and what the last Fetch found. If it can't reach the remote, or `gh` isn't
  installed or signed in, the tab says so with Try again. A repo that isn't on GitHub needs no `gh`. What it
  found is kept, so it's still there after a restart.
- **Light on a busy space:** with many subagent worktrees, the tab reads the changes of those still working, then the
  first dozen of the rest (waiting for review first); the others are counted, and **Check 24 more** reads the next
  ones. After an agent's edit or command, only its own worktree is read again; a commit to the branch the others count
  from is seen from git's files, without reading them all. At most five git processes run at once.
- **Cleanup:** merged worktrees and their branches are removed after a turn or a Fetch, unless you turn that off. It
  goes by what's already on your computer (a pull request merged as of the last Fetch, or a branch merged and deleted
  on the remote as of the last fetch, yours or an agent's), so it never fetches or calls GitHub itself.

It's a community extension: Kothar doesn't ship it or turn it on for you. Install it from Kothar's Marketplace (⌘⇧X),
then turn it on. It needs Kothar 0.6.0 or later. It uses only Kothar's public [extension API](https://github.com/billwang7599/kothar/blob/main/packages/extension-api/index.ts),
the same one anyone's extension uses.

`manifest.json` lists everything it does through that API (`uses`). Kothar shows that list before you install it and in
Settings. One of them, `chatFiles`, shows as "Keeps files with each chat": Git uses it only to keep its review state
with each space.

## Working on it

You need Node 26 or later.

```sh
npm install
npm run kothar      # fetches Kothar's source at the ref in .kothar-ref into ./kothar (or set KOTHAR_DIR)
npm run typecheck   # against Kothar's extension API
npm test            # on Kothar's own core and its fake engine; no real models
npm run build       # bundles src/ into main.mjs
npm run check       # checks main.mjs and manifest.json with Kothar's own checks
```

The tests start Kothar's core with this extension, as Kothar runs it. They never call a real model or engine.

With `KOTHAR_DIR` set to a Kothar source folder (its packages installed), the typecheck, tests and check all use it
instead of `./kothar`.

To try a change in Kothar, build it, then in Kothar's Marketplace click **⋯** in the header, **Install from folder…**,
and pick this folder.

## Releases

Bump `version` in `manifest.json`, then push a tag of the same version (`v1.2.0` for `1.2.0`). The release workflow
typechecks, tests, builds and checks, then publishes `manifest.json` and `main.mjs` as the release's assets, the
Marketplace's release format. Users get new releases from the Marketplace; Kothar never installs one on its own.

## License

MIT. Kothar itself is under its own license.
