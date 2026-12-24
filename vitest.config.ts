// The tests run against Kothar's own core (scripts/kothar.mjs says where its source is), on its fake engine only.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

const kothar = resolve(process.env.KOTHAR_DIR ?? 'kothar')
const coreExports: Record<string, string> = JSON.parse(readFileSync(resolve(kothar, 'packages/core/package.json'), 'utf8')).exports

export default defineConfig({
  resolve: {
    alias: [
      // Exact, so the API's own subpaths (protocol, rpc, runner), which newer cores import, map to their files.
      { find: /^@kothar\/extension-api$/, replacement: resolve(kothar, 'packages/extension-api/index.ts') },
      { find: /^@kothar\/extension-api\/(.*)$/, replacement: `${resolve(kothar, 'packages/extension-api')}/$1.ts` },
      ...Object.entries(coreExports).map(([name, file]) => ({
        find: `@kothar/core/${name.slice(2)}`,
        replacement: resolve(kothar, 'packages/core', file),
      })),
      { find: /^@kothar\/extensions\/(.*)$/, replacement: `${kothar}/extensions/$1` },
    ],
  },
  test: { include: ['src/**/*.test.ts'], exclude: ['kothar/**', 'node_modules/**'] },
})
