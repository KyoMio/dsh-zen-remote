// check-orphan-lib.mjs — fail on stale build artifacts left in lib/ whose
// source no longer exists. The expected emit set is derived deterministically
// from both tsconfigs (same options for every input), so no tsc run is needed.
//
// Legitimately present in lib/ outside tsc outputs:
//   - lib/client.js — bundled by scripts/build-client.mjs from .client-build
import { existsSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const ts = require('typescript')
const root = join(dirname(fileURLToPath(import.meta.url)), '..')

const NON_TSC_LIB_FILES = new Set(['client.js'])

function walk(dir, rel = '') {
  const out = []
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name)
    const relPath = rel ? `${rel}/${entry.name}` : entry.name
    if (entry.isDirectory()) out.push(...walk(abs, relPath))
    else if (entry.isFile()) out.push(relPath)
  }
  return out
}

// Full input closure: include expansion PLUS every transitively imported
// file (ts.createProgram resolves the import graph). An include-only list
// would flag every transitively-reached module's lib output as an orphan.
function tsconfigInputs(configPath) {
  const configFile = ts.readConfigFile(configPath, ts.sys.readFile)
  if (configFile.error) {
    throw new Error(`failed to read ${configPath}`)
  }
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, dirname(configPath))
  const prog = ts.createProgram(parsed.fileNames, parsed.options)
  const inputs = []
  for (const sf of prog.getSourceFiles()) {
    if (prog.isSourceFileFromExternalLibrary(sf) || prog.isSourceFileDefaultLibrary(sf)) continue
    const rel = relative(root, sf.fileName).split('\\').join('/')
    if (rel.startsWith('..') || rel.startsWith('node_modules/')) continue
    inputs.push(rel)
  }
  return inputs
}

// tsc emit mapping per tsconfig, derived from each config's own compiler
// options. CRITICAL: the two configs write JS to DIFFERENT outDirs —
// tsconfig.json emits JS into lib/, but tsconfig.client.json emits JS into
// .client-build/ (only its declarations go to lib/types). Expecting client
// JS inside lib/ is exactly the blind spot ZR-3 R1 item 2 documented: a
// stale client-module JS in lib/ would pass as "expected". We only collect
// outputs that actually land under lib/.
//   tsconfig.json:        js → lib/<rel>.js        d.ts → lib/types/<rel>.d.ts
//   tsconfig.client.json: js → .client-build/<rel> d.ts → lib/types/<rel>.d.ts
function expectedOutputs(srcFile, { jsOutDir, srcPrefix = 'src/', outSubdir = '' }) {
  if (!/\.tsx?$/.test(srcFile) || srcFile.endsWith('.d.ts')) return []
  const noExt = srcFile.replace(/\.tsx?$/, '')
  const rel = noExt.startsWith(srcPrefix) ? noExt.slice(srcPrefix.length) : noExt
  const sub = outSubdir ? `${outSubdir}/${rel}` : rel
  const outputs = [
    `lib/types/${sub}.d.ts`,
    `lib/types/${sub}.d.ts.map`,
  ]
  if (jsOutDir === 'lib') {
    outputs.push(`lib/${sub}.js`, `lib/${sub}.js.map`)
  }
  return outputs
}

const expected = new Set()
const CONFIGS = [
  ['tsconfig.shared-protocol.json', 'lib', 'packages/shared-protocol/src/', 'shared-protocol'],
  ['tsconfig.json', 'lib', 'src/', ''],
  ['tsconfig.client.json', '.client-build', 'src/', ''],
]
for (const [cfg, jsOutDir, srcPrefix, outSubdir] of CONFIGS) {
  for (const srcFile of tsconfigInputs(join(root, cfg))) {
    if (!srcFile.startsWith(srcPrefix)) continue
    for (const out of expectedOutputs(srcFile, { jsOutDir, srcPrefix, outSubdir })) expected.add(out)
  }
}

const orphans = []
for (const file of walk(join(root, 'lib'))) {
  const rel = `lib/${file}`
  if (expected.has(rel)) continue
  const stripped = rel.replace(/^lib\//, '')
  if (NON_TSC_LIB_FILES.has(stripped)) continue
  orphans.push(rel)
}

if (orphans.length) {
  console.error('✗ lib/ 死产物门禁失败：发现残留过期构建产物（对应 src 源文件已不存在或不在 tsconfig 产出列表）')
  for (const f of orphans) {
    console.error(`  发现残留构建产物 ${f}，对应 src 源文件已不存在。请运行 pnpm build 清理并重建 lib/（或手动删除 ${f}）。`)
  }
  console.error('  说明：lib/client.js 是打包产物（非 tsc 输出）已豁免；运行 pnpm build 会先清理再全量重建 lib/。')
  process.exit(1)
}
console.log(`✓ lib/ 死产物门禁通过（${expected.size} 个 lib/ 落位产物（tsc JS+声明+map，客户端 JS 按配置落在 .client-build/ 不计入）全部对得上源码，无孤儿）`)
