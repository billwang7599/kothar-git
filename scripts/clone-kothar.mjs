// Fetches Kothar's source at the ref in .kothar-ref into ./kothar, with its runtime packages, for the tests, the
// typecheck and the check. Nothing from it ends up in main.mjs.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync } from 'node:fs'

const ref = readFileSync('.kothar-ref', 'utf8').trim()
const run = (cmd, args, cwd) => execFileSync(cmd, args, { stdio: 'inherit', ...(cwd && { cwd }) })
if (existsSync('kothar')) rmSync('kothar', { recursive: true, force: true })
run('git', ['init', '-q', 'kothar'])
run('git', ['fetch', '-q', '--depth', '1', 'https://github.com/billwang7599/kothar', ref], 'kothar')
run('git', ['checkout', '-q', 'FETCH_HEAD'], 'kothar')
// Its packages, types included, for the typecheck; scripts skipped, so no Electron download.
run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], 'kothar')
console.log(`Kothar ${ref} is in ./kothar`)
