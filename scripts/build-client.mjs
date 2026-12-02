import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const jsPrinter = ts.createPrinter({ removeComments: true })

const root = dirname(fileURLToPath(new URL('../package.json', import.meta.url)))
const buildDir = join(root, '.client-build')
const outputPath = join(root, 'lib', 'client.js')
const DEFAULT_PAIRING_ORIGIN = 'https://console.zen-remote.com'
const rawPairingOrigin = process.env.ZR_OFFICIAL_PAIRING_ORIGIN?.trim()
const pairingOrigin = rawPairingOrigin === 'none' || rawPairingOrigin === 'off'
  ? ''
  : (rawPairingOrigin || DEFAULT_PAIRING_ORIGIN)
const pairingUrl = pairingOrigin ? new URL(pairingOrigin) : null
if (pairingUrl && (pairingUrl.protocol !== 'https:' || pairingUrl.username || pairingUrl.password ||
  pairingUrl.pathname !== '/' || pairingUrl.search || pairingUrl.hash)) {
  throw new Error('ZR_OFFICIAL_PAIRING_ORIGIN must be an HTTPS origin')
}

async function collectSources(dir, { rel = '' } = {}) {
  const sources = new Map()
  for (const entry of (await readdir(dir, { withFileTypes: true }))) {
    const abs = join(dir, entry.name)
    const relPath = rel ? `${rel}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      for (const [k, v] of await collectSources(abs, { rel: relPath })) {
        sources.set(k, v)
      }
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      let body = (await readFile(abs, 'utf8')).replace(/\n?\/\/# sourceMappingURL=.*$/u, '')
      const sf = ts.createSourceFile(relPath, body, ts.ScriptTarget.ES2022, false, ts.ScriptKind.JS)
      body = jsPrinter.printFile(sf)
      if (entry.name.endsWith('.css.js') || entry.name === 'wizard-css.js') {
        body = body.replace(/\/\*[\s\S]*?\*\//g, '')
      }
      sources.set(relPath, body)
    }
  }
  return sources
}

const sources = await collectSources(buildDir)

const REQUIRE_RE = /require\("(\.[^"]+\.js)"\)/g
const resolveChild = (parent, rel) => {
  const joined = posix.join(posix.dirname(parent), rel)
  return joined === '.' ? '' : joined
}

const visited = new Set()
const order = []
const visit = (file) => {
  if (visited.has(file)) return
  visited.add(file)
  const src = sources.get(file)
  if (!src) throw new Error(`client module not found for require: ${file}`)
  for (const match of src.matchAll(REQUIRE_RE)) {
    visit(resolveChild(file, match[1]))
  }
  order.push(file)
}
visit('client/index.js')

const modules = order
  .map((file) => {
    const src = sources.get(file).replace(REQUIRE_RE, (m, rel) => `require("./${resolveChild(file, rel)}")`)
    return `__modules[${JSON.stringify(file)}] = function (require, module, exports) {\n${src}\n};`
  })
  .join('\n')

const wrapped = [
  'window.__ModuleLoader__.load({ id: "dsh-zen-remote", factory: (require) => {',
  `var __zrOfficialPairingOrigin = ${JSON.stringify(pairingUrl?.origin ?? '')};`,
  'var __modules = {};',
  modules,
  'var __cache = {};',
  'function __localRequire(id) {',
  '  if (id.charCodeAt(0) !== 46) return require(id);',
  '  id = id.slice(2);',
  '  var cached = __cache[id];',
  '  if (cached) return cached.exports;',
  '  var module = { exports: {} };',
  '  __cache[id] = module;',
  '  __modules[id](__localRequire, module, module.exports);',
  '  return module.exports;',
  '}',
  'var module = { exports: {} };',
  '__modules["client/index.js"](__localRequire, module, module.exports);',
  'return module.exports; } });',
  '',
].join('\n')

await mkdir(dirname(outputPath), { recursive: true })
const hostOriginPath = join(root, 'lib', 'official-pairing-origin.js')
const hostOriginSource = await readFile(hostOriginPath, 'utf8')
const hostOriginLine = /^export const OFFICIAL_PAIRING_ORIGIN = .*;$/m
if (!hostOriginLine.test(hostOriginSource)) throw Error('Cannot inject official pairing origin into host build')
await writeFile(hostOriginPath, hostOriginSource.replace(hostOriginLine, () =>
  `export const OFFICIAL_PAIRING_ORIGIN = ${JSON.stringify(pairingUrl?.origin ?? '')};`))
await writeFile(outputPath, wrapped)
await rm(join(root, 'lib', 'client.js.map'), { force: true })
await rm(buildDir, { recursive: true, force: true })
console.log(`client bundle written: ${outputPath} (${order.length} modules inlined)`)
