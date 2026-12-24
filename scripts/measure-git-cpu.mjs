// How many git processes the Git extension starts in a space with many subagent worktrees, and how long they hold
// the main thread. A measure, not a test: it starts real git, so run it on a test machine, not a busy Mac.
//
//   node scripts/measure-git-cpu.mjs --bundle main.mjs --dir /tmp/some-new-dir [--worktrees 130] [--core old|fixed]
//
// --bundle: a built main.mjs (npm run build), so the same measure runs on an older commit's build.
// --dir: a new, empty folder it makes the repo and worktrees in (left there; delete it yourself).
// --core old: draws a tab on every host.refresh once it was opened, as Kothar 0.6 does, even after it closed.
//   fixed: draws it only while a window shows it.
//
// Prints one JSON object: per scenario, git and gh processes started, the most running at once, processes a second,
// time the main thread spent inside spawn, and the longest event-loop stall.
import { spawn, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'

const args = Object.fromEntries(
  process.argv.slice(2).reduce((pairs, arg, i, all) => (arg.startsWith('--') ? [...pairs, [arg.slice(2), all[i + 1]]] : pairs), []),
)
if (!args.bundle || !args.dir) {
  console.error('usage: measure-git-cpu.mjs --bundle main.mjs --dir <new empty dir> [--worktrees 130] [--core old|fixed]')
  process.exit(2)
}
const N = Number(args.worktrees ?? 130)
const core = args.core === 'fixed' ? 'fixed' : 'old'
const dir = resolve(args.dir)
if (existsSync(dir) && readdirSync(dir).length) {
  console.error(`${dir} isn't empty`)
  process.exit(2)
}
mkdirSync(dir, { recursive: true })

// --- The repo: a main checkout with an origin, the space's worktree, and N subagent worktrees, each with a commit and
// an uncommitted change, as a busy space has.
const g = (cwd, ...a) => execFileSync('git', ['-C', cwd, '-c', 'user.name=T', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' })
const origin = join(dir, 'origin.git')
const folder = join(dir, 'repo')
execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
mkdirSync(folder)
g(folder, 'init', '-q', '-b', 'main')
for (let i = 0; i < 200; i++) {
  mkdirSync(join(folder, `src/d${i % 10}`), { recursive: true })
  writeFileSync(join(folder, `src/d${i % 10}/f${i}.ts`), `export const v${i} = ${i}\n`.repeat(20))
}
g(folder, 'add', '.')
g(folder, 'commit', '-q', '-m', 'first')
g(folder, 'remote', 'add', 'origin', origin)
g(folder, 'push', '-q', '-u', 'origin', 'main')
g(folder, 'fetch', '-q', 'origin')
g(folder, 'remote', 'set-head', 'origin', 'main')
const work = join(dir, 'work')
const lead = join(work, 'repo')
g(folder, 'worktree', 'add', '-q', '-b', 'kothar/lead', lead, 'main')
const workers = []
for (let i = 0; i < N; i++) {
  const path = join(dir, 'workers', `w${i}`, 'repo')
  mkdirSync(join(dir, 'workers', `w${i}`), { recursive: true })
  g(folder, 'worktree', 'add', '-q', '-b', `sub/w${i}`, path, 'kothar/lead')
  writeFileSync(join(path, `src/d${i % 10}/f${i % 200}.ts`), `changed ${i}\n`)
  g(path, 'commit', '-q', '-am', `work ${i}`)
  writeFileSync(join(path, `src/d1/new${i}.ts`), `new ${i}\n`)
  const state = i < 10 ? 'working' : i < 30 ? 'review' : 'kept'
  workers.push({ folder, path, branch: `sub/w${i}`, from: 'kothar/lead', worker: `sub${i}`, name: `Subagent ${i}`, state })
}

// --- A host that starts real processes and counts them, and draws open panels on refresh as Kothar's core does.
const counts = { started: 0, running: 0, peak: 0, spawnMs: 0, byCommand: new Map() }
const resetCounts = () => Object.assign(counts, { started: 0, peak: counts.running, spawnMs: 0, byCommand: new Map(), first: 0, last: 0 })
const run = (command, argv, options = {}) =>
  new Promise((done) => {
    counts.started++
    counts.last = performance.now()
    if (counts.started === 1) counts.first = counts.last
    counts.running++
    counts.peak = Math.max(counts.peak, counts.running)
    const what = command === 'git' ? `git ${argv.find((a, i) => i > 1 && !a.startsWith('-') && argv[i - 1] !== '-c') ?? ''}` : `${command} ${argv[0] ?? ''}`
    counts.byCommand.set(what, (counts.byCommand.get(what) ?? 0) + 1)
    const t = performance.now()
    let child
    try {
      child = spawn(command, argv, { cwd: options.cwd, env: { ...process.env, ...options.env } })
    } catch (error) {
      counts.running--
      return done({ code: null, stdout: '', stderr: String(error) })
    }
    counts.spawnMs += performance.now() - t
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

const storageOf = () => {
  const files = new Map()
  return {
    dir: join(dir, 'storage'),
    read: (n) => files.get(n),
    write: (n, t) => void files.set(n, t),
    append: (n, t) => void files.set(n, (files.get(n) ?? '') + t),
    remove: (n) => void files.delete(n),
    list: () => [...files].map(([name, t]) => ({ name, size: t.length })),
  }
}
const spaceStorage = storageOf()
const extStorage = storageOf()
const at = new Date().toISOString()
const chatOf = (id, extra) => ({ id, title: id, status: 'idle', archived: false, keepsContext: true, folders: [folder], files: [], createdAt: at, ...extra })
const leadChat = chatOf('space')
const subChats = workers.map((w) => chatOf(w.worker, { parentId: 'space', worker: true, status: w.state === 'working' ? 'working' : 'idle' }))
const chats = [leadChat, ...subChats]
const space = { id: 'space', name: 'Space', workDir: work, folders: [{ path: folder, git: true }], checkouts: [{ folder, path: lead, branch: 'kothar/lead', from: 'main' }], workerCheckouts: workers }

let ext
const opened = new Set()
const shown = new Set()
const renders = new Set()
const panelOf = (id) => ext.panels.find((p) => p.id === id)
const values = { cleanup: false, checkCommands: '', checkAfterTurn: false }
const draw = (chatId, panelId) => {
  const chat = chats.find((c) => c.id === chatId)
  const p = panelOf(panelId)
  const r = Promise.resolve(p.render(chat, { host, values })).catch(() => {})
  renders.add(r)
  r.finally(() => renders.delete(r))
  return r
}
const host = {
  run,
  spawn: () => {
    throw new Error('no checks in the measure')
  },
  space: (id) => (chats.some((c) => c.id === id) ? space : undefined),
  chats: () => chats,
  chat: (id) => chats.find((c) => c.id === id),
  refresh: (chatId) => {
    for (const key of core === 'old' ? opened : shown) {
      const [c, p] = key.split('\n')
      if (chatId === undefined || chatId === c) void draw(c, p)
    }
  },
  spaceValues: () => ({}),
  chatStorage: () => spaceStorage,
  storage: extStorage,
  note: () => {},
  error: () => {},
  now: () => new Date(),
  send: () => {},
  openInEditor: () => {},
  openTerminal: () => {},
  reviewSubagent: async () => ({ ok: false, reason: 'not in the measure' }),
  setSpaceValue: () => {},
}

// Waits until no git runs, no draw is under way and none is waiting on a timer, for a quiet stretch.
const settle = async (quietMs = 400) => {
  let quietSince = performance.now()
  for (;;) {
    await new Promise((r) => setTimeout(r, 25))
    if (counts.running || renders.size) quietSince = performance.now()
    else if (performance.now() - quietSince >= quietMs) return
  }
}

let LIVE = 3000
const elMonitor = monitorEventLoopDelay({ resolution: 5 })
const measure = async (name, body) => {
  await settle()
  resetCounts()
  elMonitor.reset()
  elMonitor.enable()
  const elu0 = performance.eventLoopUtilization()
  const t0 = performance.now()
  const extra = await body()
  // A live redraw can wait on a timer up to the extension's quiet time: wait that out too.
  await settle(LIVE + 300)
  const ms = performance.now() - t0
  const elu = performance.eventLoopUtilization(elu0)
  elMonitor.disable()
  return {
    name,
    processes: counts.started,
    peakAtOnce: counts.peak,
    // Over the time processes were being started, not the quiet wait after.
    perSecond: counts.started > 1 ? Math.round((counts.started / Math.max(1, counts.last - counts.first)) * 1000) : counts.started,
    spawnBlockedMs: Math.round(counts.spawnMs),
    mainThreadBusyMs: Math.round(elu.active),
    maxStallMs: Math.round(elMonitor.max / 1e6),
    wallMs: Math.round(ms),
    ...extra,
    top: Object.fromEntries([...counts.byCommand].sort((a, b) => b[1] - a[1]).slice(0, 8)),
  }
}

const toolCall = (chat, path, i) => {
  const toolId = `t${i}-${chat.id}`
  ext.onEvent(chat, { type: 'tool.started', kind: 'edit', toolId, summary: 'Edit file', input: {} }, { host, values })
  writeFileSync(join(path, `src/d2/edit${i}.ts`), `edit ${i}\n`)
  ext.onEvent(chat, { type: 'tool.completed', toolId }, { host, values })
}

const mod = await import(pathToFileURL(resolve(args.bundle)).href)
ext = mod.createGitExtension ? mod.createGitExtension() : mod.default
LIVE = mod.LIVE_REFRESH_MS ?? 3000
const working = workers.filter((w) => w.state === 'working')
const results = []
let n = 0

// 1. Opening the tab in the space's chat.
results.push(
  await measure('open tab', async () => {
    const key = `space\n${ext.panels[0].id}`
    opened.add(key)
    shown.add(key)
    const t = performance.now()
    await draw('space', key.split('\n')[1])
    return { firstDrawMs: Math.round(performance.now() - t) }
  }),
)
// 2. One tool call by a subagent with the tab open, after the live redraw's quiet time.
const single = async (label) => {
  return measure(label, async () => toolCall(subChats[0], working[0].path, n++))
}
// 3. A busy space: the working subagents each make a tool call every 250 ms for 8 s.
const burst = (label) =>
  measure(label, async () => {
    const end = performance.now() + 8000
    let calls = 0
    while (performance.now() < end) {
      for (let i = 0; i < working.length; i++) toolCall(subChats[workers.indexOf(working[i])], working[i].path, n++), calls++
      await new Promise((r) => setTimeout(r, 250))
    }
    return { toolCalls: calls }
  })
results.push(await single('tool call, tab open'))
results.push(await burst('busy space, tab open'))
// Closing the tab: a window stops showing it. Kothar 0.6 still draws it (core old).
for (const key of shown) shown.delete(key)
results.push(await single('tool call, tab closed'))
results.push(await burst('busy space, tab closed'))
ext.onStop?.()
console.log(JSON.stringify({ worktrees: N, core, bundle: args.bundle, results }, null, 2))
process.exit(0)
