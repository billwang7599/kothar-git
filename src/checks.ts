import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import type { ExtensionHost, ExtensionStorage } from '@kothar/extension-api'

export type Severity = 'error' | 'warning' | 'info'

// One problem a tool reported. file: relative to the repo's root when it's inside it, else as the tool printed it.
export type Problem = { file: string; line: number; column?: number; severity: Severity; message: string; source: string; rule?: string }

type Parser = (out: string, root: string) => Problem[]

// A tool to run in the repo's root. parse throws when the output isn't what the tool prints.
export type Tool = { name: string; command: string; args: string[]; parse: Parser; timeoutMs: number }

// What became of each tool in a run: done (with its count), failed (with why, and its output for Details), stopped by
// the user, or skipped before it ran.
export type ToolOutcome = {
  name: string
  state: 'done' | 'failed' | 'stopped' | 'skipped'
  count?: number
  error?: string
  output?: string
}

// A finished run of one repo's checks. tree: the working tree's fingerprint when it ran, to tell when it's stale.
export type CheckResults = { at: string; tree?: string; tools: ToolOutcome[]; problems: Problem[]; more: number }

export const CHECKS_FILE = 'review-checks.json'
export const MAX_PROBLEMS = 500
export const TOOL_TIMEOUT_MS = 120_000
export const SLOW_TOOL_TIMEOUT_MS = 300_000
export const MAX_OUTPUT_BYTES = 5 * 1024 * 1024
const OUTPUT_KEPT = 4000

const severityOf = (text: string | number | undefined): Severity => {
  const s = String(text ?? '').toLowerCase()
  if (s === '2' || s === 'error' || s === 'fatal') return 'error'
  if (s === '1' || s.startsWith('warn')) return 'warning'
  return 'info'
}

// A tool's path in the repo's terms: relative to root (or to where root really is, as /tmp is /private/tmp on macOS).
export function relativePath(root: string, file: string) {
  const clean = file.replace(/^\.\//, '')
  if (!isAbsolute(clean)) return clean
  let real = root
  try {
    real = realpathSync(root)
  } catch {}
  for (const base of [root, real]) if (clean.startsWith(`${base.replace(/\/$/, '')}/`)) return clean.slice(base.replace(/\/$/, '').length + 1)
  return clean
}

const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined)

const problem = (p: Omit<Problem, 'column' | 'rule'> & { column?: number | undefined; rule?: string | null | undefined }): Problem => ({
  file: p.file,
  line: p.line,
  ...(p.column !== undefined && { column: p.column }),
  severity: p.severity,
  message: p.message.trim(),
  source: p.source,
  ...(p.rule && { rule: p.rule }),
})

export const parseEslint: Parser = (out, root) => {
  const files = JSON.parse(out) as { filePath: string; messages: { line?: number; column?: number; severity: number; message: string; ruleId?: string | null }[] }[]
  if (!Array.isArray(files)) throw new Error('not ESLint JSON')
  return files.flatMap((f) =>
    f.messages.map((m) =>
      problem({ file: relativePath(root, f.filePath), line: num(m.line) ?? 1, column: num(m.column), severity: severityOf(m.severity), message: m.message, source: 'ESLint', rule: m.ruleId }),
    ),
  )
}

export const parseBiome: Parser = (out, root) => {
  const report = JSON.parse(out) as { diagnostics?: { severity?: string; message?: string; description?: string; category?: string; location?: { path?: string | { file?: string }; start?: { line?: number; column?: number } } }[] }
  if (!Array.isArray(report.diagnostics)) throw new Error('not Biome JSON')
  return report.diagnostics.flatMap((d) => {
    const path = typeof d.location?.path === 'string' ? d.location.path : d.location?.path?.file
    const line = num(d.location?.start?.line)
    if (!path || !line) return []
    const rule = d.category?.replace(/^lint\//, '')
    return [problem({ file: relativePath(root, path), line, column: num(d.location?.start?.column), severity: severityOf(d.severity), message: d.message ?? d.description ?? '', source: 'Biome', rule })]
  })
}

const TSC_PAREN = /^(.+?)\((\d+),(\d+)\): (error|warning|message) (TS\d+): (.*)$/
const TSC_PRETTY = /^(.+?):(\d+):(\d+) - (error|warning|message) (TS\d+): (.*)$/

export const parseTsc: Parser = (out, root) =>
  out.split('\n').flatMap((line) => {
    const m = line.match(TSC_PAREN) ?? line.match(TSC_PRETTY)
    if (!m) return []
    const [, file = '', row, col, level, code, message = ''] = m
    return [problem({ file: relativePath(root, file), line: Number(row), column: Number(col), severity: severityOf(level), message, source: 'tsc', rule: code })]
  })

export const parseRuff: Parser = (out, root) => {
  const found = JSON.parse(out) as { filename: string; code?: string | null; message: string; severity?: string; location?: { row?: number; column?: number } }[]
  if (!Array.isArray(found)) throw new Error('not Ruff JSON')
  return found.map((d) =>
    problem({ file: relativePath(root, d.filename), line: num(d.location?.row) ?? 1, column: num(d.location?.column), severity: d.severity ? severityOf(d.severity) : 'warning', message: d.message, source: 'Ruff', rule: d.code }),
  )
}

const MYPY = /^(.+?):(\d+):(?:(\d+):)? (error|warning|note): (.*?)(?:\s+\[([\w-]+)\])?$/

export const parseMypy: Parser = (out, root) =>
  out.split('\n').flatMap((line) => {
    const m = line.match(MYPY)
    if (!m) return []
    const [, file = '', row, col, level, message = '', rule] = m
    return [problem({ file: relativePath(root, file), line: Number(row), column: col ? Number(col) : undefined, severity: severityOf(level), message, source: 'mypy', rule })]
  })

export const parsePyright: Parser = (out, root) => {
  const report = JSON.parse(out) as { generalDiagnostics?: { file: string; severity: string; message: string; rule?: string; range?: { start?: { line?: number; character?: number } } }[] }
  if (!Array.isArray(report.generalDiagnostics)) throw new Error('not Pyright JSON')
  return report.generalDiagnostics.map((d) =>
    problem({
      file: relativePath(root, d.file),
      line: (d.range?.start?.line ?? 0) + 1,
      column: (d.range?.start?.character ?? 0) + 1,
      severity: severityOf(d.severity),
      message: d.message.split('\n')[0] ?? '',
      source: 'Pyright',
      rule: d.rule,
    }),
  )
}

// cargo's JSON lines: one object a line, the compiler's messages among build notes.
export const parseClippy: Parser = (out, root) => {
  let read = false
  const found = out.split('\n').flatMap((line) => {
    if (!line.startsWith('{')) return []
    const entry = JSON.parse(line) as { reason?: string; message?: { level?: string; message?: string; code?: { code?: string } | null; spans?: { file_name: string; line_start: number; column_start: number; is_primary: boolean }[] } }
    read = true
    const m = entry.message
    if (entry.reason !== 'compiler-message' || !m) return []
    const span = m.spans?.find((s) => s.is_primary)
    if (!span) return []
    return [problem({ file: relativePath(root, span.file_name), line: span.line_start, column: span.column_start, severity: severityOf(m.level), message: m.message ?? '', source: 'clippy', rule: m.code?.code })]
  })
  if (!read && out.trim()) throw new Error('not cargo JSON')
  return found
}

const PATH_LINE = /(?:^|[\s(])((?:\.{0,2}\/)?[\w@+.-]+(?:\/[\w@+.-]+)*\.[A-Za-z0-9]+)(?::(\d+)(?::(\d+))?|\((\d+),(\d+)\))[:\s)]+(.*)$/

// Any path:line:col or path:line (or tsc's path(line,col)) in plain output, such as go vet's or a custom command's.
export function pathLineProblems(out: string, root: string, source: string, fallback: Severity = 'warning'): Problem[] {
  return out.split('\n').flatMap((line) => {
    const m = line.match(PATH_LINE)
    if (!m) return []
    const [, file = '', row, col, prow, pcol, rest = ''] = m
    const level = rest.match(/^(error|warning|warn|info|note)\b[:\s]*/i)
    const message = (level ? rest.slice(level[0].length) : rest).trim() || line.trim()
    return [
      problem({
        file: relativePath(root, file),
        line: Number(row ?? prow),
        column: col || pcol ? Number(col ?? pcol) : undefined,
        severity: level ? severityOf(level[1]) : fallback,
        message,
        source,
      }),
    ]
  })
}

// How the planner looks at the repo: a file's text, and where a command is.
export type Look = { read(path: string): string | undefined; which(name: string, root: string): string | undefined }

export const realLook: Look = {
  read: (path) => {
    try {
      return readFileSync(path, 'utf8')
    } catch {
      return undefined
    }
  },
  which: (name, root) => {
    const local = ['node_modules/.bin', '.venv/bin', 'venv/bin'].map((d) => join(root, d))
    const path = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
    for (const dir of [...local, ...path]) {
      const at = join(dir, name)
      try {
        if (statSync(at).isFile()) return at
      } catch {}
    }
    return undefined
  },
}

// The tools a repo uses, by its config files and package.json or pyproject.toml, that are installed; and those it uses
// that aren't. custom: the user's commands, one per line, run with sh.
export function planTools(root: string, custom: string[], look: Look = realLook) {
  const has = (...names: string[]) => names.some((n) => look.read(join(root, n)) !== undefined)
  let pkg: Record<string, unknown> = {}
  try {
    pkg = JSON.parse(look.read(join(root, 'package.json')) ?? '{}')
  } catch {}
  const deps = new Set(['dependencies', 'devDependencies', 'peerDependencies'].flatMap((k) => Object.keys((pkg[k] as object) ?? {})))
  const pyproject = look.read(join(root, 'pyproject.toml')) ?? ''
  const setupCfg = look.read(join(root, 'setup.cfg')) ?? ''
  const eslintConfigs = ['js', 'mjs', 'cjs', 'ts', 'mts', 'cts'].map((e) => `eslint.config.${e}`)
  const wanted: (Omit<Tool, 'command' | 'timeoutMs'> & { bin: string; uses: boolean; slow?: boolean; shell?: boolean })[] = [
    {
      name: 'ESLint',
      bin: 'eslint',
      uses: has(...eslintConfigs, '.eslintrc', '.eslintrc.js', '.eslintrc.cjs', '.eslintrc.json', '.eslintrc.yml', '.eslintrc.yaml') || 'eslintConfig' in pkg || deps.has('eslint'),
      args: ['--format', 'json', '.'],
      parse: parseEslint,
    },
    { name: 'Biome', bin: 'biome', uses: has('biome.json', 'biome.jsonc') || deps.has('@biomejs/biome'), args: ['lint', '--reporter=json', '.'], parse: parseBiome },
    { name: 'tsc', bin: 'tsc', uses: has('tsconfig.json'), args: ['--noEmit', '--pretty', 'false', '-p', '.'], parse: parseTsc },
    { name: 'Ruff', bin: 'ruff', uses: has('ruff.toml', '.ruff.toml') || /^\[tool\.ruff/m.test(pyproject), args: ['check', '--output-format', 'json', '.'], parse: parseRuff },
    {
      name: 'mypy',
      bin: 'mypy',
      uses: has('mypy.ini', '.mypy.ini') || /^\[tool\.mypy/m.test(pyproject) || /^\[mypy/m.test(setupCfg),
      args: ['--show-column-numbers', '--no-error-summary', '--no-pretty', '--no-color-output', '.'],
      parse: parseMypy,
    },
    { name: 'Pyright', bin: 'pyright', uses: has('pyrightconfig.json') || /^\[tool\.pyright/m.test(pyproject), args: ['--outputjson'], parse: parsePyright },
    { name: 'clippy', bin: 'cargo', uses: has('Cargo.toml'), args: ['clippy', '--message-format=json', '-q'], parse: parseClippy, slow: true },
    { name: 'go vet', bin: 'go', uses: has('go.mod'), args: ['vet', './...'], parse: (out, r) => pathLineProblems(out, r, 'go vet'), slow: true, shell: true },
  ]
  const tools: Tool[] = []
  const skipped: ToolOutcome[] = []
  for (const w of wanted) {
    if (!w.uses) continue
    const command = look.which(w.bin, root)
    if (!command) {
      skipped.push({ name: w.name, state: 'skipped', error: `${w.name} isn’t installed` })
      continue
    }
    const timeoutMs = w.slow ? SLOW_TOOL_TIMEOUT_MS : TOOL_TIMEOUT_MS
    // go vet writes its findings to stderr, which spawn doesn't pass on.
    if (w.shell) tools.push({ name: w.name, command: 'sh', args: ['-c', 'exec 2>&1; exec "$0" "$@"', command, ...w.args], parse: w.parse, timeoutMs })
    else tools.push({ name: w.name, command, args: w.args, parse: w.parse, timeoutMs })
  }
  for (const line of custom.map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))) {
    tools.push({ name: line, command: 'sh', args: ['-c', `exec 2>&1\n${line}`], parse: (out, r) => pathLineProblems(out, r, line.split(/\s+/)[0] ?? line), timeoutMs: SLOW_TOOL_TIMEOUT_MS })
  }
  return { tools, skipped }
}

export const customCommands = (value: unknown) => (typeof value === 'string' ? value.split('\n') : [])

type Spawn = ExtensionHost['spawn']

const tail = (text: string) => (text.length > OUTPUT_KEPT ? `…\n${text.slice(-OUTPUT_KEPT)}` : text)
const seconds = (ms: number) => `${Math.round(ms / 1000)} s`

export type RunOptions = {
  spawn: Spawn
  root: string
  tools: Tool[]
  skipped?: ToolOutcome[]
  chat?: string
  now: () => Date
  maxBytes?: number
  // Called as each tool starts and ends, with every tool's outcome so far (undefined: not started yet).
  onProgress?: (outcomes: (ToolOutcome | { name: string; state: 'running' } | undefined)[]) => void
}

// Runs the tools one after another. stop() ends the one running and skips the rest; the run still finishes with what
// it has.
export function runChecks(options: RunOptions): { done: Promise<Omit<CheckResults, 'tree'>>; stop: () => void } {
  const { spawn, root, tools, chat, maxBytes = MAX_OUTPUT_BYTES } = options
  let stopped = false
  let current: { stop(): void } | undefined
  const outcomes: (ToolOutcome | { name: string; state: 'running' } | undefined)[] = tools.map(() => undefined)
  const problems: Problem[] = []
  const one = async (tool: Tool): Promise<ToolOutcome> => {
    let out = ''
    let over = false
    let late = false
    let proc
    try {
      proc = await spawn(tool.command, tool.args, { cwd: root, env: { NO_COLOR: '1', FORCE_COLOR: '0' }, ...(chat && { chat }) })
    } catch (error) {
      return { name: tool.name, state: 'failed', error: `Couldn’t start ${tool.name}`, output: error instanceof Error ? error.message : String(error) }
    }
    if (stopped) {
      proc.stop()
      return { name: tool.name, state: 'stopped' }
    }
    current = proc
    const exit = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
      const timer = setTimeout(() => {
        late = true
        proc.stop()
      }, tool.timeoutMs)
      proc.onOutput((chunk) => {
        if (over) return
        out += chunk
        if (out.length > maxBytes) {
          over = true
          proc.stop()
        }
      })
      proc.onExit((code, stderr) => {
        clearTimeout(timer)
        resolve({ code, stderr })
      })
    })
    current = undefined
    const output = tail([out, exit.stderr].filter((s) => s.trim()).join('\n'))
    if (stopped) return { name: tool.name, state: 'stopped' }
    if (late) return { name: tool.name, state: 'failed', error: `${tool.name} took longer than ${seconds(tool.timeoutMs)}, so it was stopped`, output }
    if (over) return { name: tool.name, state: 'failed', error: `${tool.name} printed more than ${Math.round(maxBytes / 1024 / 1024)} MB, so it was stopped`, output }
    let found: Problem[]
    try {
      found = tool.parse(out, root)
    } catch {
      return { name: tool.name, state: 'failed', error: `${tool.name} printed nothing Kothar could read`, output }
    }
    if (!found.length && exit.code !== 0) {
      return { name: tool.name, state: 'failed', error: `${tool.name} failed (exit code ${exit.code ?? 'none'}) without reporting problems`, output }
    }
    problems.push(...found)
    return { name: tool.name, state: 'done', count: found.length }
  }
  const done = (async () => {
    for (let i = 0; i < tools.length; i++) {
      if (stopped) {
        outcomes[i] = { name: tools[i]!.name, state: 'stopped' }
        continue
      }
      outcomes[i] = { name: tools[i]!.name, state: 'running' }
      options.onProgress?.(outcomes)
      outcomes[i] = await one(tools[i]!)
      options.onProgress?.(outcomes)
    }
    return {
      at: options.now().toISOString(),
      tools: [...(outcomes as ToolOutcome[]), ...(options.skipped ?? [])],
      problems: problems.slice(0, MAX_PROBLEMS),
      more: Math.max(0, problems.length - MAX_PROBLEMS),
    }
  })()
  return {
    done,
    stop: () => {
      stopped = true
      current?.stop()
    },
  }
}

type Run = ExtensionHost['run']

// The working tree as it is now: HEAD, the diff against it and the untracked files with their sizes and times. Any edit
// changes it.
export async function treeFingerprint(run: Run, root: string): Promise<string | undefined> {
  if (!existsSync(root)) return undefined
  const git = async (args: string[]) => {
    const r = await run('git', ['-C', root, ...args], { cwd: root, timeoutMs: 30_000 })
    return r.code === 0 ? r.stdout : ''
  }
  const [head, diff, untracked] = await Promise.all([git(['rev-parse', 'HEAD']), git(['diff', 'HEAD', '--no-ext-diff']), git(['ls-files', '--others', '--exclude-standard', '-z'])])
  const hash = createHash('sha1').update(head).update('\0').update(diff).update('\0')
  for (const file of untracked.split('\0').filter(Boolean)) {
    try {
      const s = statSync(join(root, file))
      hash.update(`${file}\0${s.size}\0${s.mtimeMs}\0`)
    } catch {
      hash.update(`${file}\0gone\0`)
    }
  }
  return hash.digest('hex')
}

export function loadChecks(storage: ExtensionStorage): Record<string, CheckResults> {
  try {
    const saved = JSON.parse(storage.read(CHECKS_FILE) ?? '{}')
    return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {}
  } catch {
    return {}
  }
}

export function saveChecks(storage: ExtensionStorage, checks: Record<string, CheckResults>) {
  if (Object.keys(checks).length) storage.write(CHECKS_FILE, `${JSON.stringify(checks)}\n`)
  else storage.remove(CHECKS_FILE)
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`

// "2 errors, 1 warning", for a file's row or a repo's heading.
export function countText(problems: Pick<Problem, 'severity'>[]) {
  const by = (s: Severity) => problems.filter((p) => p.severity === s).length
  const parts = [plural(by('error'), 'error'), plural(by('warning'), 'warning'), `${by('info')} info`]
  return parts.filter((p) => !p.startsWith('0 ')).join(', ')
}

// The tools' names as a list: "ESLint and tsc", "ESLint, Biome and tsc".
export function namesText(names: string[]) {
  if (names.length <= 1) return names.join('')
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
}
