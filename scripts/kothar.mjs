// Where Kothar's source is: $KOTHAR_DIR, or ./kothar (npm run kothar clones it there). The tests and the check use
// Kothar's own core, so they test this extension exactly as Kothar runs it.
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

export const kotharDir = resolve(process.env.KOTHAR_DIR ?? 'kothar')

export function requireKothar() {
  if (!existsSync(resolve(kotharDir, 'packages/core/src/main.ts'))) {
    console.error(`No Kothar source in ${kotharDir}. Run npm run kothar, or set KOTHAR_DIR to a Kothar checkout.`)
    process.exit(1)
  }
  return kotharDir
}
