// Checks the built extension as Kothar will before it runs it, with Kothar's own checks (from the Kothar source, see
// scripts/kothar.mjs): manifest.json is valid, main.mjs is one self-contained ES module under 5 MB whose default export is
// the extension the manifest names, and it does nothing its manifest's "uses" doesn't list, whether through an
// Extension field, a host call or Node's own APIs. Run after npm run build.
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { requireKothar } from './kothar.mjs'

const kothar = requireKothar()
const core = (file) => import(pathToFileURL(join(kothar, 'packages/core/src', file)).href)
const { checkExtensionManifest, MAX_EXTENSION_BYTES } = await core('catalog-check.ts')
// These lists have files of their own since Kothar 0.6.1; before that they were in extensions.ts.
const split = existsSync(join(kothar, 'packages/core/src/extension-uses.ts'))
const { usesOf, HOST_USES, FREE_HOST_CALLS } = await core(split ? 'extension-uses.ts' : 'extensions.ts')
const { nodeUsesOf } = await core(split ? 'main-scan.ts' : 'extensions.ts')

const fail = (message) => {
  console.error(`FAIL ${message}`)
  process.exit(1)
}

let manifest
try {
  manifest = checkExtensionManifest(JSON.parse(readFileSync('manifest.json', 'utf8')))
} catch (error) {
  fail(`manifest.json: ${error.message}`)
}
const tag = process.env.GITHUB_REF_NAME
if (tag?.startsWith('v') && tag !== `v${manifest.version}`) fail(`the tag ${tag} doesn't match manifest.json's version ${manifest.version}`)

let size
try {
  size = statSync('main.mjs').size
} catch {
  fail('there is no main.mjs: run npm run build')
}
if (size > MAX_EXTENSION_BYTES) fail(`main.mjs is over ${MAX_EXTENSION_BYTES} bytes`)
const source = readFileSync('main.mjs', 'utf8')
const imported = [...source.matchAll(/(?:^|[\s;])(?:import|export)\b[^'"`]*?\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]/g)]
  .map((m) => m[1] ?? m[2])
  .filter((name) => !name.startsWith('node:'))
if (imported.length) fail(`main.mjs imports ${imported.join(', ')}; bundle everything except node: built-ins`)

const extension = (await import(pathToFileURL('main.mjs').href)).default
if (!extension || typeof extension !== 'object') fail('main.mjs has no default export')
if (extension.id !== manifest.id) fail(`the extension's id "${extension.id}" isn't manifest.json's "${manifest.id}"`)

// Host calls, read from the text: every host.<call> main.mjs makes must be free or listed.
const calls = [...new Set([...source.matchAll(/\bhost\??\.(\w+)/g)].map((m) => m[1]))]
const closed = calls.filter((call) => !(call in HOST_USES) && !FREE_HOST_CALLS.includes(call))
if (closed.length) fail(`main.mjs calls host.${closed.join(', host.')}, which community extensions can't use`)
const needed = [...usesOf(extension), ...nodeUsesOf(source), ...calls.map((call) => HOST_USES[call]).filter(Boolean)]
const unlisted = [...new Set(needed)].filter((use) => !manifest.uses.includes(use))
if (unlisted.length) fail(`the extension uses ${unlisted.map((u) => `"${u}"`).join(', ')} without listing it in manifest.json`)
const unused = manifest.uses.filter((use) => !needed.includes(use))
if (unused.length) fail(`manifest.json lists ${unused.map((u) => `"${u}"`).join(', ')}, which the extension doesn't use`)
console.log(`ok   ${manifest.id} ${manifest.version} (uses ${manifest.uses.join(', ')})`)
