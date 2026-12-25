// Typechecks against Kothar's source where scripts/kothar.mjs says it is: $KOTHAR_DIR, or ./kothar. tsconfig.json's
// paths name ./kothar, and tsc can't read the environment; so with KOTHAR_DIR elsewhere this writes
// tsconfig.kothar.json (ignored by git), the same config with its paths pointing there, and checks with that.
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { kotharDir, requireKothar } from './kothar.mjs'

requireKothar()
let project = 'tsconfig.json'
if (kotharDir !== resolve('kothar')) {
  const { paths } = JSON.parse(readFileSync('tsconfig.json', 'utf8')).compilerOptions
  const moved = Object.fromEntries(Object.entries(paths).map(([name, files]) => [name, files.map((file) => file.replace(/^\.\/kothar\//, `${kotharDir}/`))]))
  writeFileSync('tsconfig.kothar.json', `${JSON.stringify({ extends: './tsconfig.json', compilerOptions: { paths: moved } }, null, 2)}\n`)
  project = 'tsconfig.kothar.json'
}
try {
  execFileSync(resolve('node_modules/.bin/tsc'), ['-p', project, ...process.argv.slice(2)], { stdio: 'inherit' })
} catch (error) {
  process.exit(error.status ?? 1)
}
