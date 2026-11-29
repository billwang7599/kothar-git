import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { ExtensionHost, ExtensionProcess } from '@kothar/extension-api'
import { sandboxingMachine } from '@kothar/core/test-machine'
import {
  countText,
  namesText,
  parseBiome,
  parseClippy,
  parseEslint,
  parseMypy,
  parsePyright,
  parseRuff,
  parseTsc,
  pathLineProblems,
  planTools,
  relativePath,
  runChecks,
  treeFingerprint,
  type Look,
  type Tool,
} from './checks.ts'

const fixture = (name: string) => readFileSync(join(import.meta.dirname, 'fixtures/checks', name), 'utf8')
// Where the fixtures were captured; ESLint and Ruff print the real path of /tmp.
const FX = '/tmp/kothar-p2-r21-projects/fx'
const real = (path: string) => path.replace(/^\/tmp\//, '/private/tmp/')

it('reads ESLint’s JSON, with paths made relative even when ESLint prints the real path', () => {
  const found = parseEslint(fixture('eslint.json'), real(`${FX}/js`))
  expect(found[0]).toEqual({ file: 'src/a.js', line: 2, column: 12, severity: 'error', message: "Expected '===' and instead saw '=='.", source: 'ESLint', rule: 'eqeqeq' })
  expect(found.find((p) => p.rule === 'no-console')?.severity).toBe('warning')
  expect(relativePath('/a/b', '/a/b/c/d.ts')).toBe('c/d.ts')
  expect(relativePath('/a/b', './c.ts')).toBe('c.ts')
  expect(relativePath('/a/b', '/elsewhere/c.ts')).toBe('/elsewhere/c.ts')
})

it('reads Biome’s JSON reporter, dropping lint/ from its rules', () => {
  const found = parseBiome(fixture('biome.json'), `${FX}/js`)
  expect(found.map((p) => [p.file, p.line, p.severity, p.rule])).toEqual([
    ['biome.json', 1, 'info', 'deserialize'],
    ['src/a.js', 2, 'error', 'suspicious/noDoubleEquals'],
    ['src/a.js', 3, 'error', 'suspicious/noDebugger'],
  ])
})

it('reads tsc’s plain and pretty lines', () => {
  expect(parseTsc(fixture('tsc.txt'), `${FX}/js`)).toEqual([
    { file: 'src/b.ts', line: 1, column: 14, severity: 'error', message: "Type 'string' is not assignable to type 'number'.", source: 'tsc', rule: 'TS2322' },
    { file: 'src/b.ts', line: 3, column: 12, severity: 'error', message: "Property 'nope' does not exist on type 'string'.", source: 'tsc', rule: 'TS2339' },
  ])
  expect(parseTsc("src/x.ts:4:2 - error TS1005: ';' expected.", '/r')[0]).toMatchObject({ file: 'src/x.ts', line: 4, column: 2, rule: 'TS1005' })
})

it('reads Ruff’s, mypy’s and Pyright’s output, Pyright’s lines from 0 made from 1', () => {
  const root = real(`${FX}/py`)
  expect(parseRuff(fixture('ruff.json'), root).map((p) => [p.file, p.line, p.column, p.rule])).toEqual([
    ['app.py', 1, 8, 'F401'],
    ['app.py', 9, 7, 'F821'],
  ])
  expect(parseMypy(fixture('mypy.txt'), root).map((p) => [p.file, p.line, p.column, p.rule])).toEqual([
    ['app.py', 8, 17, 'arg-type'],
    ['app.py', 9, 7, 'name-defined'],
  ])
  const pyright = parsePyright(fixture('pyright.json'), root)
  expect(pyright.map((p) => [p.file, p.line, p.column, p.rule])).toEqual([
    ['app.py', 8, 17, 'reportArgumentType'],
    ['app.py', 9, 7, 'reportUndefinedVariable'],
  ])
  expect(pyright[0]!.message).not.toContain('\n')
})

it('reads clippy’s JSON lines by each message’s primary span', () => {
  expect(parseClippy(fixture('clippy.json'), `${FX}/rs`).map((p) => [p.file, p.line, p.severity, p.rule])).toEqual([
    ['src/main.rs', 6, 'warning', 'unused_variables'],
    ['src/main.rs', 3, 'error', 'clippy::eq_op'],
  ])
  expect(() => parseClippy('error: could not find `Cargo.toml`', '/r')).toThrow()
})

it('finds path:line:col and path:line in plain output, such as go vet’s', () => {
  expect(pathLineProblems(fixture('govet.txt'), `${FX}/go`, 'go vet')).toEqual([
    { file: 'main.go', line: 6, column: 14, severity: 'warning', message: 'fmt.Printf format %d has arg "text" of wrong type string', source: 'go vet' },
  ])
  const custom = pathLineProblems('src/a.py:12: error: bad thing\nlib/b.rb:3 trailing space\nok, 2 files\nsrc/c.ts(4,5): warning: odd', '/r', 'make')
  expect(custom.map((p) => [p.file, p.line, p.column, p.severity, p.message])).toEqual([
    ['src/a.py', 12, undefined, 'error', 'bad thing'],
    ['lib/b.rb', 3, undefined, 'warning', 'trailing space'],
    ['src/c.ts', 4, 5, 'warning', 'odd'],
  ])
})

const look = (files: Record<string, string>, installed: string[]): Look => ({
  read: (path) => files[path.replace(/^\/repo\//, '')],
  which: (name, root) => (installed.includes(name) ? `${root}/node_modules/.bin/${name}` : undefined),
})

it('picks the tools a repo uses and has installed, lists the ones it lacks, and adds custom commands', () => {
  const repo = look(
    {
      'package.json': JSON.stringify({ devDependencies: { eslint: '9', '@biomejs/biome': '2' } }),
      'tsconfig.json': '{}',
      'pyproject.toml': '[project]\nname = "x"\n\n[tool.ruff]\nline-length = 100\n',
    },
    ['eslint', 'tsc'],
  )
  const { tools, skipped } = planTools('/repo', ['npm run lint', '', '# a note'], repo)
  expect(tools.map((t) => t.name)).toEqual(['ESLint', 'tsc', 'npm run lint'])
  expect(tools[0]!.args).toEqual(['--format', 'json', '.'])
  expect(tools[2]!.command).toBe('sh')
  expect(skipped.map((s) => [s.name, s.error])).toEqual([
    ['Biome', 'Biome isn’t installed'],
    ['Ruff', 'Ruff isn’t installed'],
  ])
  expect(planTools('/repo', [], look({ 'README.md': '# hi' }, ['eslint', 'tsc']))).toEqual({ tools: [], skipped: [] })
  const go = planTools('/repo', [], look({ 'go.mod': 'module x', 'Cargo.toml': '' }, ['go', 'cargo'])).tools
  expect(go.map((t) => t.name)).toEqual(['clippy', 'go vet'])
  expect(go[1]!.command).toBe('sh')
})

// A spawn that plays scripted processes: each prints its chunks, then exits with its code, or never exits.
function fakeSpawn(script: Record<string, { chunks?: string[]; code?: number | null; hang?: boolean; fail?: boolean }>) {
  const stopped: string[] = []
  const spawn: ExtensionHost['spawn'] = async (command) => {
    const s = script[command] ?? {}
    if (s.fail) throw new Error(`spawn ${command} ENOENT`)
    let out: ((c: string) => void) | undefined
    let exit: ((code: number | null, tail: string) => void) | undefined
    const proc: ExtensionProcess = {
      onOutput: (l) => void (out = l),
      onExit: (l) => {
        exit = l
        if (!s.hang) queueMicrotask(() => {
          for (const c of s.chunks ?? []) out?.(c)
          exit?.(s.code ?? 0, '')
        })
      },
      stop: () => {
        stopped.push(command)
        queueMicrotask(() => exit?.(null, ''))
      },
    }
    return proc
  }
  return { spawn, stopped }
}

const tool = (name: string, over: Partial<Tool> = {}): Tool => ({ name, command: name, args: [], parse: (out) => pathLineProblems(out, '/r', name), timeoutMs: 1000, ...over })
const now = () => new Date('2026-11-28T00:00:00.000Z')

it('runs each tool, keeps the others’ results when one fails, and gives a failure its output for Details', async () => {
  const { spawn } = fakeSpawn({
    a: { chunks: ['src/x.ts:1:2 error: one\n'], code: 1 },
    b: { chunks: ['Something broke\n'], code: 2 },
    c: { fail: true },
    d: { chunks: ['{not json'], code: 1 },
  })
  const json = (out: string) => (JSON.parse(out), [])
  const { done } = runChecks({ spawn, root: '/r', now, tools: [tool('a'), tool('b'), tool('c'), tool('d', { parse: json })], skipped: [{ name: 'Ruff', state: 'skipped', error: 'Ruff isn’t installed' }] })
  const results = await done
  expect(results.problems).toEqual([{ file: 'src/x.ts', line: 1, column: 2, severity: 'error', message: 'one', source: 'a' }])
  expect(results.tools.map((t) => [t.name, t.state, t.error])).toEqual([
    ['a', 'done', undefined],
    ['b', 'failed', 'b failed (exit code 2) without reporting problems'],
    ['c', 'failed', 'Couldn’t start c'],
    ['d', 'failed', 'd printed nothing Kothar could read'],
    ['Ruff', 'skipped', 'Ruff isn’t installed'],
  ])
  expect(results.tools[1]!.output).toContain('Something broke')
})

it('stops a tool past its time limit or its output cap, and caps the problems kept', async () => {
  vi.useFakeTimers()
  try {
    const many = Array.from({ length: 600 }, (_, i) => `f.ts:${i + 1}:1 error: e\n`).join('')
    const { spawn, stopped } = fakeSpawn({ slow: { hang: true }, loud: { chunks: ['x'.repeat(15000), 'y'.repeat(15000)] }, many: { chunks: [many], code: 1 } })
    const running = runChecks({ spawn, root: '/r', now, maxBytes: 20_000, tools: [tool('slow', { timeoutMs: 5000 }), tool('loud'), tool('many')] })
    await vi.advanceTimersByTimeAsync(5001)
    const results = await running.done
    expect(stopped).toEqual(['slow', 'loud'])
    expect(results.tools[0]!.error).toBe('slow took longer than 5 s, so it was stopped')
    expect(results.tools[1]!.error).toMatch(/^loud printed more than 0 MB, so it was stopped$/)
    expect(results.problems).toHaveLength(500)
    expect(results.more).toBe(100)
  } finally {
    vi.useRealTimers()
  }
})

it('Stop ends the tool running and skips the rest, keeping what ran', async () => {
  const { spawn, stopped } = fakeSpawn({ a: { chunks: ['a.ts:1:1 error: x\n'], code: 1 }, b: { hang: true }, c: {} })
  const progress: string[][] = []
  const running = runChecks({ spawn, root: '/r', now, tools: [tool('a'), tool('b'), tool('c')], onProgress: (o) => progress.push(o.map((x) => x?.state ?? 'waiting')) })
  await vi.waitFor(() => expect(progress.at(-1)).toEqual(['done', 'running', 'waiting']))
  running.stop()
  const results = await running.done
  expect(stopped).toEqual(['b'])
  expect(results.tools.map((t) => t.state)).toEqual(['done', 'stopped', 'stopped'])
  expect(results.problems).toHaveLength(1)
})

it('counts and names in words', () => {
  expect(countText([{ severity: 'error' }, { severity: 'error' }, { severity: 'warning' }])).toBe('2 errors, 1 warning')
  expect(countText([{ severity: 'info' }])).toBe('1 info')
  expect(namesText(['ESLint', 'tsc'])).toBe('ESLint and tsc')
  expect(namesText(['ESLint', 'Biome', 'tsc'])).toBe('ESLint, Biome and tsc')
})

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

it('the working tree’s fingerprint changes with any edit, tracked or not, and only then', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kothar-r21-tree-')))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=T', '-c', 'user.email=t@t', ...args])
  git('init', '-q', '-b', 'main')
  writeFileSync(join(dir, 'a.ts'), 'one\n')
  git('add', '.')
  git('commit', '-qm', 'first')
  const run: ExtensionHost['run'] = (c, a, o) => sandboxingMachine.run(c, a, { ...o, cwd: o?.cwd ?? dir })
  const first = await treeFingerprint(run, dir)
  expect(await treeFingerprint(run, dir)).toBe(first)
  writeFileSync(join(dir, 'a.ts'), 'two\n')
  const edited = await treeFingerprint(run, dir)
  expect(edited).not.toBe(first)
  writeFileSync(join(dir, 'new.ts'), 'x\n')
  expect(await treeFingerprint(run, dir)).not.toBe(edited)
  expect(await treeFingerprint(run, join(dir, 'gone'))).toBeUndefined()
})
