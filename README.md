# Kothar Git

The Git extension for [Kothar](https://github.com/billwang7599/kothar), a desktop app for running coding agents.

See each git folder's branch, changes and pull request, and review changes like a pull request.

- **A Git tab** in every space with git folders: one card a checkout, with its branch shown under its status ("On main"), how far it is from its upstream, how much changed, and its pull request when `gh` is signed in.
- **A review like a pull request's:** a pop-out with each changed file's diff, where you comment on lines and send every comment to the agent at once.
- **Branches as stacks,** each opening in a pop-out where you can try a branch or delete one.
- **Checks and problems** from the project's own tools (tsc, eslint, ruff, clippy and others), shown beside the diff.
- **Cleanup:** merged checkouts and their branches are removed after a turn, unless you turn that off.

It's a community extension: Kothar doesn't ship it or turn it on for you. Install it from Kothar's Marketplace (⌘⇧X),
then turn it on. It uses only Kothar's public [extension API](https://github.com/billwang7599/kothar/blob/main/packages/extension-api/index.ts),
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

To try a change in Kothar, build it, then in Kothar's Marketplace click **⋯** in the header, **Install from folder…**,
and pick this folder.

## Releases

Bump `version` in `manifest.json`, then push a tag of the same version (`v1.2.0` for `1.2.0`). The release workflow
typechecks, tests, builds and checks, then publishes `manifest.json` and `main.mjs` as the release's assets, the
Marketplace's release format. Users get new releases from the Marketplace; Kothar never installs one on its own.

## License

MIT. Kothar itself is under its own license.
