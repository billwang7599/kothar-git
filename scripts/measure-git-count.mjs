// How many git processes opening the Git tab and one review start, in a space with 150 subagent worktrees and 300 more
// branches (20 stacks of 10 pushed with pull requests, 100 only on this computer). A measure, not a test: it starts
// real git, so run it on a test machine.
//
//   node scripts/measure-git-count.mjs --bundle main.mjs --dir /tmp/some-new-dir
//
// Works on this commit's build and on older ones (which had a separate stack pop-out), so the same numbers compare.
// Prints one JSON object: per step, git processes started and the busiest commands.
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, arg, i, all) => (arg.startsWith('--') ? [...pairs, [arg.slice(2), all[i + 1]]] : pairs), []))
if (!args.bundle || !args.dir) {
  console.error('usage: measure-git-count.mjs --bundle main.mjs --dir <new empty dir>')
  process.exit(2)
}
const WORKTREES = 150
const STACKS = 20
const LAYERS = 10
const LOCAL = 100
const dir = resolve(args.dir)
if (existsSync(dir) && readdirSync(dir).length) {
  console.error(`${dir} isn't empty`)
  process.exit(2)
}
mkdirSync(dir, { recursive: true })

const env = { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t' }
const g = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8', env }).trim()
const origin = join(dir, 'origin.git')
const folder = join(dir, 'repo')
execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
mkdirSync(folder)
g(folder, 'init', '-q', '-b', 'main')
for (let i = 0; i < 50; i++) writeFileSync(join(folder, `f${i}.ts`), `export const v${i} = ${i}\n`.repeat(20))
g(folder, 'add', '.')
g(folder, 'commit', '-q', '-m', 'first')
g(folder, 'remote', 'add', 'origin', origin)
g(folder, 'push', '-q', '-u', 'origin', 'main')
g(folder, 'remote', 'set-head', 'origin', 'main')
// Branches made without a checkout: a commit with one file changed, on the commit below.
const tree = (parent, file, text) => {
  const blob = execFileSync('git', ['-C', folder, 'hash-object', '-w', '--stdin'], { input: text, encoding: 'utf8' }).trim()
  const index = join(dir, 'index.tmp')
  const e = { ...env, GIT_INDEX_FILE: index }
  execFileSync('git', ['-C', folder, 'read-tree', parent], { env: e })
  execFileSync('git', ['-C', folder, 'update-index', '--add', '--cacheinfo', `100644,${blob},${file}`], { env: e })
  return execFileSync('git', ['-C', folder, 'write-tree'], { env: e, encoding: 'utf8' }).trim()
}
const commit = (parent, file, text, message) => execFileSync('git', ['-C', folder, 'commit-tree', tree(parent, file, text), '-p', parent, '-m', message], { env, encoding: 'utf8' }).trim()
const main = g(folder, 'rev-parse', 'main')
const open = {}
let number = 1000
for (let s = 0; s < STACKS; s++) {
  let below = main
  for (let l = 1; l <= LAYERS; l++) {
    const name = `feat/s${s}-l${l}`
    below = commit(below, `s${s}/l${l}.ts`, `export const layer = ${l}\n`.repeat(30), `Stack ${s} layer ${l}`)
    g(folder, 'branch', name, below)
    // 195 of the 200 have an open pull request.
    if (s * LAYERS + l <= 195) open[name] = { number: ++number, title: `Stack ${s}: layer ${l}`, url: `https://example.invalid/pull/${number}` }
  }
}
g(folder, 'push', '-q', 'origin', '--all')
for (let i = 0; i < LOCAL; i++) g(folder, 'branch', `local/b${i}`, commit(main, `local${i}.ts`, `export const x = ${i}\n`, `Local work ${i}`))
const work = join(dir, 'work')
const lead = join(work, 'repo')
g(folder, 'worktree', 'add', '-q', '-b', 'kothar/lead', lead, 'main')
const workers = []
for (let i = 0; i < WORKTREES; i++) {
  const path = join(dir, 'workers', `w${i}`, 'repo')
  mkdirSync(join(dir, 'workers', `w${i}`), { recursive: true })
  g(folder, 'worktree', 'add', '-q', '-b', `sub/w${i}`, path, 'kothar/lead')
  writeFileSync(join(path, `f${i % 50}.ts`), `changed ${i}\n`)
  g(path, 'commit', '-q', '-am', `work ${i}`)
  writeFileSync(join(path, `new${i}.ts`), `new ${i}\n`)
  const state = i < 10 ? 'working' : i < 30 ? 'review' : 'kept'
  workers.push({ folder, path, branch: `sub/w${i}`, from: 'kothar/lead', worker: `sub${i}`, name: `Subagent ${i}`, state })
}

const counts = { started: 0, running: 0, byCommand: new Map() }
const run = (command, argv, options = {}) =>
  new Promise((done) => {
    counts.started++
    counts.running++
    const what = command === 'git' ? `git ${argv.find((a, i) => i > 1 && !a.startsWith('-') && argv[i - 1] !== '-c' && argv[i - 1] !== '-C') ?? ''}` : `${command} ${argv[0] ?? ''}`
    counts.byCommand.set(what, (counts.byCommand.get(what) ?? 0) + 1)
    const child = spawn(command, argv, { cwd: options.cwd, env: { ...process.env, ...options.env } })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => (stdout += d))
    child.stderr.on('data', (d) => (stderr += d))
    child.on('error', (error) => (stderr += String(error)))
    child.on('close', (code) => {
      counts.running--
      done({ code, stdout, stderr })
    })
  })
const storageOf = (seed = {}) => {
  const files = new Map(Object.entries(seed))
  return {
    dir: join(dir, 'storage'),
    read: (n) => files.get(n),
    write: (n, t) => void files.set(n, t),
    append: (n, t) => void files.set(n, (files.get(n) ?? '') + t),
    remove: (n) => void files.delete(n),
    list: () => [...files].map(([name, t]) => ({ name, size: t.length })),
  }
}
// What a Fetch found, as if one ran a minute ago: the open pull requests of the lead's repo.
const fetched = { [lead]: { at: Date.now() - 60_000, prs: {}, open } }
const extStorage = storageOf({ 'remote.json': JSON.stringify(fetched) })
const spaceStorage = storageOf()
const at = new Date().toISOString()
const chatOf = (id, extra) => ({ id, title: id, status: 'idle', archived: false, keepsContext: true, folders: [folder], files: [], createdAt: at, ...extra })
const leadChat = chatOf('space')
const chats = [leadChat, ...workers.map((w) => chatOf(w.worker, { parentId: 'space', worker: true, status: w.state === 'working' ? 'working' : 'idle' }))]
const space = { id: 'space', name: 'Space', workDir: work, folders: [{ path: folder, git: true }], checkouts: [{ folder, path: lead, branch: 'kothar/lead', from: 'main' }], workerCheckouts: workers }
const host = {
  run,
  spawn: () => {
    throw new Error('no checks in the measure')
  },
  space: (id) => (chats.some((c) => c.id === id) ? space : undefined),
  chats: () => chats,
  chat: (id) => chats.find((c) => c.id === id),
  // Panels draw only when the measure asks, as an unseen tab would.
  refresh: () => {},
  spaceValues: () => ({}),
  setSpaceValue: () => {},
  chatStorage: () => spaceStorage,
  storage: extStorage,
  note: () => {},
  error: () => {},
  now: () => new Date(),
  send: () => {},
}
const ext = (await import(pathToFileURL(resolve(args.bundle)).href)).default
const context = { host, values: { cleanup: false, checkCommands: '', checkAfterTurn: false } }
const panel = (id) => ext.panels.find((p) => p.id === id)
const quiet = () => new Promise((r) => setTimeout(r, 300))
const step = async (name, body) => {
  await quiet()
  counts.started = 0
  counts.byCommand = new Map()
  await body()
  await quiet()
  while (counts.running) await quiet()
  return { name, git: counts.started, top: Object.fromEntries([...counts.byCommand].sort((a, b) => b[1] - a[1]).slice(0, 6)) }
}
const old = !!panel('changes-stack')
const steps = []
steps.push(await step('open the tab', () => panel('changes').render(leadChat, context)))
// A subagent's worktree waiting for review, and a pull request in the middle of a stack.
const worktree = workers[12].path
const branch = 'feat/s7-l5'
if (old) {
  steps.push(
    await step('open a worktree’s review', async () => {
      await panel('changes').onAction({ name: 'popout', value: { path: worktree } }, leadChat, context)
      await panel('changes-review').render(leadChat, context)
    }),
  )
  steps.push(
    await step('open a pull request in a stack', async () => {
      // Its stack's card first (the pop-out opens on the whole stack), then the branch in it.
      await panel('changes').onAction({ name: 'stack', value: { repo: lead, group: 'stack:feat/s7-l1' } }, leadChat, context)
      await panel('changes-stack').render(leadChat, context)
      await panel('changes-stack').onAction({ name: 'stack-branch', value: branch }, leadChat, context)
      await panel('changes-stack').render(leadChat, context)
    }),
  )
} else {
  steps.push(
    await step('open a worktree’s review', async () => {
      await panel('changes').onAction({ name: 'open', value: { kind: 'worktree', path: worktree } }, leadChat, context)
      await panel('changes-review').render(leadChat, context)
    }),
  )
  steps.push(
    await step('open a pull request in a stack', async () => {
      await panel('changes').onAction({ name: 'open', value: { kind: 'branch', repo: lead, branch } }, leadChat, context)
      await panel('changes-review').render(leadChat, context)
    }),
  )
}
ext.onStop?.()
console.log(JSON.stringify({ bundle: args.bundle, layout: old ? 'old (separate stack pop-out)' : 'new (one review)', worktrees: WORKTREES, branches: STACKS * LAYERS + LOCAL, steps }, null, 2))
process.exit(0)
