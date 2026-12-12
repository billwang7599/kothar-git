# Kothar Git

The Git extension for [Kothar](https://github.com/billwang7599/kothar), a desktop app for running coding agents.

- **A Git tab** in every space with git folders: one row a checkout, with its branch, how far it is from its upstream, how much changed, and its pull request when `gh` is signed in.
- **A review like a pull request's:** a pop-out with each changed file's diff, where you comment on lines and send every comment to the agent at once.
- **Branches as stacks,** each opening in a pop-out where you can try a branch or delete one.
- **Checks and problems** from the project's own tools (tsc, eslint, ruff, clippy and others), shown beside the diff.
- **Cleanup:** merged checkouts and their branches are removed after a turn, unless you turn that off.

Kothar ships with this extension and turns it on for new installs, so there's nothing to install. It's a community
extension: it uses only Kothar's public [extension API](https://github.com/billwang7599/kothar/blob/main/packages/extension-api/index.ts), the
same one anyone's extension uses, and lives here so it can be worked on on its own.

`manifest.json` lists everything it does through that API (`uses`). Kothar shows that list in Settings.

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

To try a change in Kothar, build it, copy `manifest.json` and `main.mjs` into a Kothar checkout's `extensions/git/`,
and restart `npm run dev` there. Kothar's own check (`npm run check:bundled` in Kothar) then reports that the files
aren't the pinned release, so the copy can't be committed by mistake.

## Releases

Bump `version` in `manifest.json`, then push a tag of the same version (`v1.2.0` for `1.2.0`). The release workflow
typechecks, tests, builds and checks, then publishes `manifest.json` and `main.mjs` as the release's assets, the
Marketplace's release format.

Kothar's app carries a pinned release of this extension. A new release reaches users when Kothar's pin moves to it, in
a Kothar update they choose to install. Kothar never checks GitHub for it in the background.

## License

MIT. Kothar itself is under its own license.
