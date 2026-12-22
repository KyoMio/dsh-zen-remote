/* dsh-zen-remote · the adapters' PLUGGABILITY contract (PB-11)
 *
 * 用户硬要求：适配器整块移除后不影响其他功能。三项检查钉住它：
 *  ① 以空适配器数组跑一遍插件桥协作全链路——核心转发一个字节都不差；
 *  ② 静态扫描 src 下的全部 ts：`src/adapters/` 之外只有接线文件（src/index.ts）
 *     import `./adapters/index`，且任何文件都不得 import 适配器子目录——
 *     删目录的爆炸半径被钉在 `src/adapters/index.ts` 这一处注册表上；
 *  ③ tsconfig.json 不得硬编码适配器子目录文件，且删除适配器子目录并清空 ADAPTERS 后编译通过；
 *  ④ ADAPTERS 里每个适配器形状合法（versions 非空、路由可规范化）。
 */
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const http = require('node:http')
const ts = require('typescript')

const ROOT = path.join(__dirname, '..')
const SRC = path.join(ROOT, 'src')

const importLib = async (name) => import(pathToFileURL(path.join(__dirname, '..', 'lib', name)).href)

/** ② The static import scan. */
function scanAdapterImports() {
  const entries = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      if (entry.name.endsWith('.ts')) entries.push(path.relative(SRC, full).split(path.sep).join('/'))
    }
  }
  walk(SRC)
  const indexImporters = []
  const subdirImporters = []
  for (const file of entries) {
    const text = fs.readFileSync(path.join(SRC, file), 'utf8')
    // Both import shapes: the static `from '...'` and the dynamic
    // `import('...')` — an adapter pulled in dynamically would dodge the
    // delete-the-directory guarantee just as surely.
    const specs = [
      ...[...text.matchAll(/from\s+['"]([^'"]*adapters\/[^'"]*)['"]/g)].map((match) => match[1]),
      ...[...text.matchAll(/import\(\s*['"]([^'"]*adapters\/[^'"]*)['"]\s*\)/g)].map((match) => match[1]),
    ]
    for (const spec of specs) {
      if (/adapters\/index/.test(spec)) indexImporters.push(file)
      else if (/adapters\/types/.test(spec)) {
        // The author-face types module — adapter code and types.ts itself
        // only; a framework file importing it would drag the directory into
        // the delete blast radius. types.ts importing the CORE is fine (the
        // dependency arrow points the right way), and so is anything INSIDE
        // adapters/.
        if (file.startsWith('adapters/')) continue
        subdirImporters.push(`${file} -> ${spec} (types must only be imported from inside adapters/)`)
      } else subdirImporters.push(`${file} -> ${spec} (adapter subdirectories are importable from nowhere)`)
    }
  }
  return { indexImporters, subdirImporters }
}

test('PB-11 pluggable: the import scan — only the wiring sees the adapters directory', () => {
  const { indexImporters, subdirImporters } = scanAdapterImports()
  assert.deepEqual(
    indexImporters.filter((file) => file !== 'index.ts'),
    [],
    `only src/index.ts may import ./adapters/index — found: ${indexImporters.join(', ')}`,
  )
  assert.ok(indexImporters.includes('index.ts'), 'the wiring import exists (the array is actually consumed)')
  assert.deepEqual(subdirImporters, [], `no file may import an adapter subdirectory or the types outside adapters/ — found: ${subdirImporters.join(', ')}`)
  const indexText = fs.readFileSync(path.join(SRC, 'index.ts'), 'utf8')
  assert.ok(!indexText.includes('dsh-better-sidebar'), 'src/index.ts must not contain hardcoded dsh-better-sidebar references')
})

test('PB-11 pluggable: tsconfig.json lists no src/adapters/ subdirectory files', () => {
  const tsconfig = JSON.parse(fs.readFileSync(path.join(ROOT, 'tsconfig.json'), 'utf8'))
  const includes = Array.isArray(tsconfig.include) ? tsconfig.include : []
  const adapterSubdirEntries = includes.filter((entry) => typeof entry === 'string' && /^src\/adapters\/[^/]+\//.test(entry))
  assert.deepEqual(
    adapterSubdirEntries,
    [],
    `tsconfig.json must not hardcode adapter subdirectory files — found: ${adapterSubdirEntries.join(', ')}`,
  )
})

test('PB-11 pluggable: compiling src/index.ts succeeds with ADAPTERS = [] and src/adapters/dsh-better-sidebar/ removed', () => {
  const configPath = path.join(ROOT, 'tsconfig.json')
  const configFile = ts.readConfigFile(configPath, ts.sys.readFile)
  assert.ok(!configFile.error, 'tsconfig.json parses cleanly')
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, ROOT)
  assert.deepEqual(parsed.errors, [], 'tsconfig.json has no config errors')

  const adaptersIndexPath = path.resolve(SRC, 'adapters', 'index.ts')
  const removedDir = path.resolve(SRC, 'adapters', 'dsh-better-sidebar')
  const emptyAdaptersSource = "import type { BridgeAdapter } from './types.js'\nexport const ADAPTERS: readonly BridgeAdapter[] = []\n"
  const isRemovedPath = (fileName) => {
    const rel = path.relative(removedDir, path.resolve(fileName))
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
  }

  const baseHost = ts.createCompilerHost(parsed.options)
  const host = {
    ...baseHost,
    fileExists: (fileName) => (isRemovedPath(fileName) ? false : baseHost.fileExists(fileName)),
    directoryExists: baseHost.directoryExists
      ? (dirName) => (isRemovedPath(dirName) ? false : baseHost.directoryExists(dirName))
      : undefined,
    readFile: (fileName) => {
      if (isRemovedPath(fileName)) return undefined
      if (path.resolve(fileName) === adaptersIndexPath) return emptyAdaptersSource
      return baseHost.readFile(fileName)
    },
    getSourceFile: (fileName, languageVersion, onError, shouldCreateNewSourceFile) => {
      if (isRemovedPath(fileName)) return undefined
      if (path.resolve(fileName) === adaptersIndexPath) {
        return ts.createSourceFile(fileName, emptyAdaptersSource, languageVersion)
      }
      return baseHost.getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile)
    },
  }

  const program = ts.createProgram(parsed.fileNames, { ...parsed.options, noEmit: true }, host)
  const diagnostics = ts.getPreEmitDiagnostics(program)
  const formatted = diagnostics.map((d) => {
    const msg = ts.flattenDiagnosticMessageText(d.messageText, '\n')
    if (d.file && d.start !== undefined) {
      const { line, character } = d.file.getLineAndCharacterOfPosition(d.start)
      return `${path.relative(ROOT, d.file.fileName)}:${line + 1}:${character + 1} - TS${d.code}: ${msg}`
    }
    return `TS${d.code}: ${msg}`
  })
  assert.deepEqual(formatted, [], `tsc --noEmit must succeed without src/adapters/dsh-better-sidebar/:\n${formatted.join('\n')}`)

  const loadedRemoved = program.getSourceFiles().filter((sf) => isRemovedPath(sf.fileName))
  assert.deepEqual(loadedRemoved, [], 'no files from src/adapters/dsh-better-sidebar/ should be loaded')
})

test('BS34-3: src/client/remote-fetch.ts stays generic with no hardcoded plugin literals', () => {
  const text = fs.readFileSync(path.join(SRC, 'client', 'remote-fetch.ts'), 'utf8')
  for (const forbidden of ['/sidebar/', 'clues', 'dsh-better-sidebar']) {
    assert.ok(!text.includes(forbidden), `src/client/remote-fetch.ts must not contain ${JSON.stringify(forbidden)}`)
  }
})

test('pluggable core: src/http.ts and src/telemetry/bridge-refusal.ts contain no sidebar literals', () => {
  const httpText = fs.readFileSync(path.join(SRC, 'http.ts'), 'utf8')
  const telemetryText = fs.readFileSync(path.join(SRC, 'telemetry', 'bridge-refusal.ts'), 'utf8')
  for (const [label, text] of [
    ['src/http.ts', httpText],
    ['src/telemetry/bridge-refusal.ts', telemetryText],
  ]) {
    for (const forbidden of ['/sidebar/', 'better-sidebar', 'remote-open-unsupported', 'remote-clues-unsupported']) {
      assert.ok(!text.includes(forbidden), `${label} must not contain ${JSON.stringify(forbidden)}`)
    }
  }
})

test('PB-11 pluggable: every registered adapter is well-formed', async () => {
  const adaptersMod = await importLib('adapters/index.js')
  const core = await importLib('plugin-adapter-core.js')
  assert.ok(Array.isArray(adaptersMod.ADAPTERS), 'ADAPTERS is an array')
  for (const adapter of adaptersMod.ADAPTERS) {
    assert.ok(typeof adapter.plugin === 'string' && adapter.plugin !== '', 'plugin named')
    assert.ok(Array.isArray(adapter.versions) && adapter.versions.length > 0, `${adapter.plugin}: versions non-empty`)
    // Normalizing against the FIRST listed version must succeed — the route
    // table (paths, locators, methods) is legal. PB-27: an adapter declaring
    // generation-gated routes requires the surface digest even for a listed
    // version — the wiring always computes it, so this check offers the
    // adapter's own first whitelist key (the generation its first version
    // belongs to).
    const firstSurface = adapter.surfaces !== undefined ? Object.keys(adapter.surfaces)[0] : undefined
    const normalized = core.normalizeAdapter(adapter, adapter.versions[0], firstSurface === undefined ? undefined : { surfaceDigest: firstSurface })
    assert.ok(normalized.routes.length > 0)
    assert.ok(/^[0-9a-f]{16}$/u.test(normalized.digest), `${adapter.plugin}: the digest is the 16-hex form`)
    if (adapter.surfaceExtractor !== undefined) {
      const validated = core.validateSurfaceExtractor(adapter.surfaceExtractor)
      assert.ok(validated !== undefined)
      const emptyResult = validated.extract('')
      assert.equal(emptyResult.ok, false, `${adapter.plugin}: surfaceExtractor rejects empty source as unhealthy`)
      assert.equal(typeof emptyResult.reason, 'string')
      assert.ok(emptyResult.reason.length > 0)
    }
  }
})

test('PB-11 pluggable: dsh-better-sidebar surfaceExtractor extracts a healthy source to a whitelisted digest', async () => {
  const adaptersMod = await importLib('adapters/index.js')
  const adapter = adaptersMod.ADAPTERS.find((entry) => entry.plugin === 'dsh-better-sidebar')
  assert.ok(adapter !== undefined, 'the dsh-better-sidebar adapter is registered')
  assert.ok(adapter.surfaceExtractor !== undefined, 'the adapter carries a surfaceExtractor')
  assert.equal(typeof adapter.surfaceExtractor.extract, 'function')

  // Reproduces the 0.28.1/0.28.2 wire surface (`65a0acaeb56f87d9`) from the
  // extractor's two recognized shapes: namespaced dispatch entries and
  // `/sidebar/*` route literals.
  const methods = [
    'archive.build', 'archive.status', 'fs.createFile', 'fs.mkdir', 'fs.read', 'fs.readPage',
    'fs.remove', 'fs.rename', 'fs.search', 'fs.tree', 'fs.trees', 'git.blame', 'git.branch',
    'git.checkout', 'git.cherry-pick', 'git.commit', 'git.commit-diff', 'git.commit-model',
    'git.diff', 'git.diff-head', 'git.discard', 'git.graph', 'git.history', 'git.log',
    'git.models', 'git.pull', 'git.push', 'git.revert', 'git.show', 'git.stage', 'git.status',
    'git.suggest-message', 'git.unstage', 'git.worktrees', 'open.external', 'session.cwd',
    'session.phase', 'settings.get', 'settings.update', 'sidechat.cancel', 'sidechat.dequeue',
    'sidechat.dispose', 'sidechat.events', 'sidechat.info', 'sidechat.model', 'sidechat.models',
    'sidechat.prompt', 'sidechat.start', 'subagents.live', 'teams.taskCreate', 'teams.taskUpdate',
    'workflows.list',
  ]
  const routes = [
    '/sidebar/api', '/sidebar/api/', '/sidebar/archive', '/sidebar/bundle', '/sidebar/bundle/',
    '/sidebar/file', '/sidebar/html', '/sidebar/html/', '/sidebar/upload', '/sidebar/write',
    '/sidebar/ws/agent-opens', '/sidebar/ws/agent-terminals', '/sidebar/ws/fs-watch',
    '/sidebar/ws/sidechat',
  ]
  const methodEntries = methods.map((name) => `  ${JSON.stringify(name)}: async () => {},`).join('\n')
  const routeLiterals = routes.map((route) => JSON.stringify(route)).join(', ')
  const healthySource = `const api = {\n${methodEntries}\n}\nregister(${routeLiterals})\n`

  const result = adapter.surfaceExtractor.extract(healthySource)
  assert.equal(result.ok, true, 'healthy source extracts cleanly')
  assert.match(result.digest, /^[0-9a-f]{16}$/u, 'digest is a 16-hex string')
  assert.equal(result.digest, '65a0acaeb56f87d9')
  assert.ok(Object.hasOwn(adapter.surfaces, result.digest), 'digest hits the adapter surfaces whitelist')
})

test('PB-11 pluggable: the cooperative bridge runs COMPLETELY with an empty adapter array', async () => {
  // The minimal cooperative round trip: a declared route, a virtual id, the
  // match wrap with adapters ABSENT (the default), a fake relay — the
  // forward crosses and the answer comes back, with every adapter counter
  // at zero and the local plugin untouched.
  const interceptMod = await importLib('plugin-route-intercept.js')
  const bridgeMod = await importLib('plugin-bridge.js')

  const hits = { local: 0 }
  let raw
  const server = http.createServer((req, res) => {
    Promise.resolve(raw.match(new URL(req.url ?? '/', 'http://x').pathname)).then(async (route) => {
      if (route !== undefined) {
        await route.handler(req, res)
        return
      }
      res.writeHead(404)
      res.end()
    }).catch(() => { try { res.destroy() } catch { /* gone */ } })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  raw = {
    exact: new Map(), prefixes: new Map(), upgrades: new Map(),
    match(pathname) { return this.exact.get(pathname) },
    register(route) { this.exact.set(route.path, route); return () => undefined },
  }
  raw.register({
    path: '/coop/data',
    handler: async (req, res) => {
      hits.local += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ local: true }))
    },
  })

  const relayServer = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ remote: true, sessionId: 'session-a' }))
  })
  await new Promise((resolve) => relayServer.listen(0, '127.0.0.1', resolve))
  const relayPort = relayServer.address().port

  const DECLARED = { plugin: 'coop-plugin', version: '9.9.9', routes: [{ path: '/coop/data', scope: 'session' }] }
  const declared = bridgeMod.normalizeDeclaration(DECLARED)
  const registry = bridgeMod.createBridgeRegistry()
  registry.register(DECLARED)
  const relay = {
    pluginRequest: async (request) => {
      assert.equal(request.plugin, 'coop-plugin')
      assert.equal(request.path, '/coop/data')
      assert.equal(request.query, 'sessionId=session-a', 'the virtual id arrived as its REAL half')
      return new Response(JSON.stringify({ remote: true, sessionId: 'session-a' }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  }
  const handle = interceptMod.installPluginRouteIntercept({
    webServer: raw,
    registry,
    relay,
    getServerId: () => 'abcd1234',
    getStatus: () => bridgeMod.compareBridges(registry.list(), { 'coop-plugin': { version: '9.9.9', digest: declared.digest, serverScopeConsent: true } }, true),
  })
  try {
    const answer = await fetch(`http://127.0.0.1:${port}/coop/data?sessionId=${encodeURIComponent('zr~abcd1234~session-a')}`)
    assert.equal(answer.status, 200)
    assert.deepEqual(await answer.json(), { remote: true, sessionId: 'session-a' })
    assert.equal(hits.local, 0, 'the local plugin never ran')
    const diagnostics = handle.diagnostics()
    assert.equal(diagnostics.forwarded, 1, 'the cooperative forward happened exactly as before')
    assert.equal(diagnostics.adapterForwarded, 0, 'no adapter was involved')
  } finally {
    handle.uninstall()
    await new Promise((done) => { server.closeAllConnections(); server.close(done) })
    await new Promise((done) => { relayServer.closeAllConnections(); relayServer.close(done) })
  }
})
