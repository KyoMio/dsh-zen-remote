'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { execFile } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { createCleanupStack } = require('./helpers/cleanup.cjs')
const { captureStdout, fakePrompter } = require('./helpers/cli-harness.cjs')

const ROOT = path.join(__dirname, '..')
const ARGS_URL = pathToFileURL(path.join(ROOT, 'lib', 'cli', 'args.js')).href
const MAIN_URL = pathToFileURL(path.join(ROOT, 'lib', 'cli', 'main.js')).href
const BRIDGE_URL = pathToFileURL(path.join(ROOT, 'lib', 'plugin-bridge.js')).href
const ADAPTERS_URL = pathToFileURL(path.join(ROOT, 'lib', 'adapters', 'index.js')).href
const BIN_PATH = path.join(ROOT, 'bin', 'zen-remote.mjs')

function makeTempDir(t, prefix = 'dshzr-bridge-') {
  const stack = createCleanupStack(t)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  stack.rmTempDir(dir)
  return dir
}

function offlineDeps(extra = {}) {
  return {
    isTty: false,
    env: { LANG: 'en_US.UTF-8' },
    packageVersion: '3.1.14-test',
    discover: async () => {
      throw new Error('bridge CLI must stay 100% offline and never call discover')
    },
    execProbe: async () => {
      throw new Error('bridge CLI must stay 100% offline and never call execProbe')
    },
    spawnCommand: async () => {
      throw new Error('bridge CLI must stay 100% offline and never call spawnCommand')
    },
    ...extra,
  }
}

function execBin(args, cwd) {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [BIN_PATH, ...args],
      { cwd, env: { ...process.env, LANG: 'en_US.UTF-8', NO_COLOR: '1' } },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') {
          reject(error)
          return
        }
        resolve({
          code: error ? error.code : 0,
          stdout,
          stderr,
        })
      },
    )
  })
}

test('args: parses bridge init, bridge check, all new flags, and rejects extra positionals', async () => {
  const { parseCliArgs } = await import(ARGS_URL)

  const initBare = parseCliArgs(['bridge', 'init'])
  assert.equal(initBare.command, 'bridge.init')
  assert.equal(initBare.target, undefined)
  assert.equal(initBare.options.force, false)

  const initFull = parseCliArgs([
    'bridge', 'init', './my-plugin',
    '--plugin', '@acme/widget',
    '--plugin-version', '1.2.3',
    '--prefix', '/widget',
    '--scope', 'server',
    '--locator', 'server',
    '--out', './out-dir',
    '--force',
    '--json',
  ])
  assert.equal(initFull.command, 'bridge.init')
  assert.equal(initFull.target, './my-plugin')
  assert.equal(initFull.options.pluginName, '@acme/widget')
  assert.equal(initFull.options.pluginVersion, '1.2.3')
  assert.equal(initFull.options.routePrefix, '/widget')
  assert.equal(initFull.options.scope, 'server')
  assert.equal(initFull.options.locator, 'server')
  assert.equal(initFull.options.outDir, './out-dir')
  assert.equal(initFull.options.force, true)
  assert.equal(initFull.options.json, true)

  const checkFull = parseCliArgs([
    '--lang', 'zh',
    'bridge', 'check', './plugin-dir',
    '--manifest', './custom.json',
    '--adapter', 'sample-adapter',
    '--policy', 'deny-all',
    '--json',
  ])
  assert.equal(checkFull.command, 'bridge.check')
  assert.equal(checkFull.target, './plugin-dir')
  assert.equal(checkFull.options.lang, 'zh')
  assert.equal(checkFull.options.manifest, './custom.json')
  assert.equal(checkFull.options.adapter, 'sample-adapter')
  assert.equal(checkFull.options.policy, 'deny-all')
  assert.equal(checkFull.options.json, true)

  assert.equal(parseCliArgs(['bridge']).command, 'unknown')
  assert.equal(parseCliArgs(['bridge', 'wat']).command, 'unknown')
  assert.equal(parseCliArgs(['bridge', 'init', 'a', 'b']).command, 'unknown')
  assert.equal(parseCliArgs(['bridge', 'check', 'a', 'b']).command, 'unknown')
})

test('help: lists bridge init and bridge check cleanly in zh and en', async () => {
  const { runCli } = await import(MAIN_URL)

  const enOut = captureStdout()
  assert.equal(await runCli(['--lang', 'en', '--help'], offlineDeps({ stdout: enOut })), 0)
  assert.match(enOut.text(), /bridge init/u)
  assert.match(enOut.text(), /bridge check/u)
  assert.match(enOut.text(), /--policy/u)
  assert.match(enOut.text(), /--force/u)
  assert.doesNotMatch(enOut.text(), /[\u4e00-\u9fff]/u)

  const zhOut = captureStdout()
  assert.equal(await runCli(['--lang', 'zh', '--help'], offlineDeps({ stdout: zhOut })), 0)
  assert.match(zhOut.text(), /bridge init/u)
  assert.match(zhOut.text(), /bridge check/u)
  assert.match(zhOut.text(), /--manifest/u)
})

test('bridge init: auto-fills from package.json, emits TS or MJS Cordis wiring, enforces --force, stays offline', async (t) => {
  const { runCli } = await import(MAIN_URL)
  const { normalizeDeclaration } = await import(BRIDGE_URL)

  const tsDir = makeTempDir(t, 'dshzr-init-ts-')
  fs.writeFileSync(
    path.join(tsDir, 'package.json'),
    JSON.stringify({ name: '@acme/notes-panel', version: '1.4.2' }, null, 2),
  )
  fs.writeFileSync(path.join(tsDir, 'tsconfig.json'), '{"compilerOptions":{}}\n')

  const out = captureStdout()
  const code = await runCli(['bridge', 'init', tsDir, '--json'], offlineDeps({ stdout: out, cwd: tsDir }))
  assert.equal(code, 0)
  const result = JSON.parse(out.text())
  assert.equal(result.ok, true)
  assert.equal(result.plugin, '@acme/notes-panel')
  assert.equal(result.version, '1.4.2')
  assert.match(result.digest, /^[0-9a-f]{16}$/u)

  const manifestPath = path.join(tsDir, 'zen-remote.bridge.json')
  const wiringPath = path.join(tsDir, 'zen-remote-bridge.ts')
  assert.ok(fs.existsSync(manifestPath))
  assert.ok(fs.existsSync(wiringPath))
  assert.deepEqual(result.files, [manifestPath, wiringPath])

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  assert.equal(normalizeDeclaration(manifest).digest, result.digest)
  assert.equal(manifest.routes[0].path, '/notes-panel/data')
  assert.equal(manifest.routes[0].scope, 'session')
  assert.equal(manifest.routes[0].rewriteIds, true)

  const wiring = fs.readFileSync(wiringPath, 'utf8')
  assert.match(wiring, /readFileSync\(new URL\('\.\/zen-remote\.bridge\.json', import\.meta\.url\), 'utf8'\)/u)
  assert.match(wiring, /sub\.effect\(\(\) => \{/u)
  assert.match(wiring, /const dispose = sub\.zenRemote\.bridge\(declaration\)/u)
  assert.match(wiring, /return typeof dispose === 'function' \? dispose : undefined/u)

  // Refuses overwrite without --force.
  const refuseOut = captureStdout()
  const refuseCode = await runCli(['bridge', 'init', tsDir, '--json'], offlineDeps({ stdout: refuseOut }))
  assert.equal(refuseCode, 1)
  const refuseJson = JSON.parse(refuseOut.text())
  assert.equal(refuseJson.ok, false)
  assert.equal(refuseJson.error, 'exists')

  // Overwrites with --force and supports server scope + server locator.
  const forceOut = captureStdout()
  const forceCode = await runCli(
    ['bridge', 'init', tsDir, '--scope', 'server', '--locator', 'server', '--prefix', '/notes', '--force', '--json'],
    offlineDeps({ stdout: forceOut }),
  )
  assert.equal(forceCode, 0)
  const forceJson = JSON.parse(forceOut.text())
  assert.equal(forceJson.declaration.routes[0].scope, 'server')
  assert.deepEqual(forceJson.declaration.routes[0].locator, { in: 'server', from: 'query', name: 'targetHost' })
  assert.deepEqual(forceJson.declaration.routes[0].rewriteIds, { fields: ['items[].sessionId'] })

  // Emits .mjs when tsconfig.json is absent.
  const jsDir = makeTempDir(t, 'dshzr-init-mjs-')
  const jsOut = captureStdout()
  assert.equal(
    await runCli(['bridge', 'init', '--out', jsDir, '--plugin', 'plain-js-plugin', '--locator', 'path-segment'], offlineDeps({ stdout: jsOut })),
    0,
  )
  assert.ok(fs.existsSync(path.join(jsDir, 'zen-remote.bridge.json')))
  assert.ok(fs.existsSync(path.join(jsDir, 'zen-remote-bridge.mjs')))
  assert.ok(!fs.existsSync(path.join(jsDir, 'zen-remote-bridge.ts')))
  const jsManifest = JSON.parse(fs.readFileSync(path.join(jsDir, 'zen-remote.bridge.json'), 'utf8'))
  assert.equal(jsManifest.routes[0].prefix, true)
  assert.deepEqual(jsManifest.routes[0].locator, { in: 'path-segment', index: 0 })

  // Rejects server locator under session scope.
  const conflictDir = makeTempDir(t, 'dshzr-init-conflict-')
  const conflictOut = captureStdout()
  assert.equal(
    await runCli(['bridge', 'init', conflictDir, '--scope', 'session', '--locator', 'server', '--json'], offlineDeps({ stdout: conflictOut })),
    1,
  )
  assert.equal(JSON.parse(conflictOut.text()).error, 'invalid-locator-scope')
})

test('bridge init: interactive prompter fills declaration fields cleanly', async (t) => {
  const { runCli } = await import(MAIN_URL)
  const dir = makeTempDir(t, 'dshzr-init-tty-')
  const prompter = fakePrompter({
    inputs: ['my-interactive-plugin', '2.0.0', '/interactive'],
    selects: [0, 2],
  })
  const out = captureStdout()
  const code = await runCli(
    ['bridge', 'init', dir, '--lang', 'zh'],
    offlineDeps({ isTty: true, prompter, stdout: out }),
  )
  assert.equal(code, 0)
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'zen-remote.bridge.json'), 'utf8'))
  assert.equal(manifest.plugin, 'my-interactive-plugin')
  assert.equal(manifest.version, '2.0.0')
  assert.equal(manifest.routes[0].path, '/interactive/action')
  assert.deepEqual(manifest.routes[0].locator, { in: 'json-body', fields: ['sessionId'] })
  assert.match(out.text(), /已生成插件桥接模板/u)
})

test('bridge check: passes on bridge init output for session and server scopes, array rewriteIds, custom headers, deny wall, and upgrade routes under 2s', async (t) => {
  const { runCli } = await import(MAIN_URL)

  // 1) Session scope generated by bridge init
  const sessionDir = makeTempDir(t, 'dshzr-chk-sess-')
  fs.writeFileSync(path.join(sessionDir, 'package.json'), JSON.stringify({ name: 'demo-session-plugin', version: '0.3.0' }))
  assert.equal(await runCli(['bridge', 'init', sessionDir, '--json'], offlineDeps({ stdout: captureStdout() })), 0)

  const sessOut = captureStdout()
  assert.equal(await runCli(['bridge', 'check', sessionDir, '--json'], offlineDeps({ stdout: sessOut })), 0)
  const sessReport = JSON.parse(sessOut.text())
  assert.equal(sessReport.ok, true)
  assert.equal(sessReport.mode, 'cooperative')
  assert.equal(sessReport.plugin, 'demo-session-plugin')
  assert.equal(sessReport.version, '0.3.0')
  assert.match(sessReport.digest, /^[0-9a-f]{16}$/u)
  assert.ok(sessReport.durationMs < 2000, `expected durationMs < 2000, got ${sessReport.durationMs}`)
  assert.deepEqual(sessReport.fixes, [])
  const sessIds = new Set(sessReport.checks.map((c) => c.id))
  for (const requiredId of ['schema', 'package-sync', 'virtual-roundtrip', 'local-passthrough', 'unbridged-503', 'rewrite-ids', 'method-gate', 'policy-gate']) {
    assert.ok(sessIds.has(requiredId), `expected check "${requiredId}" in ${JSON.stringify([...sessIds])}`)
  }

  // 2) Server scope + server locator + array rewriteIds + custom headers + deny route + upgrade route
  const richDir = makeTempDir(t, 'dshzr-chk-rich-')
  fs.writeFileSync(path.join(richDir, 'package.json'), JSON.stringify({ name: 'demo-rich-plugin', version: '1.0.0' }))
  fs.writeFileSync(
    path.join(richDir, 'zen-remote.bridge.json'),
    JSON.stringify({
      plugin: 'demo-rich-plugin',
      version: '1.0.0',
      routes: [
        {
          path: '/demo-rich/roster',
          scope: 'server',
          methods: ['GET'],
          locator: { in: 'server', from: 'query', name: 'targetHost' },
          rewriteIds: { fields: ['items[].sessionId', 'groups[].members[].id'] },
          requestHeaders: ['last-event-id', 'x-trace-id'],
          responseHeaders: ['etag', 'x-content-type-options'],
          headerTimeoutMs: 30000,
        },
        {
          path: '/demo-rich/mutate',
          scope: 'session',
          methods: ['POST'],
          locator: { in: 'json-body', fields: ['sessionId'] },
          rewriteIds: true,
        },
        {
          path: '/demo-rich/local-only',
          scope: 'session',
          methods: ['POST'],
          deny: true,
        },
        {
          path: '/demo-rich/ws',
          scope: 'session',
          upgrade: true,
        },
      ],
    }, null, 2),
  )

  const richOut = captureStdout()
  assert.equal(await runCli(['bridge', 'check', richDir, '--json'], offlineDeps({ stdout: richOut })), 0)
  const richReport = JSON.parse(richOut.text())
  assert.equal(richReport.ok, true)
  assert.ok(richReport.durationMs < 2000, `expected durationMs < 2000, got ${richReport.durationMs}`)
  const richIds = new Set(richReport.checks.map((c) => c.id))
  assert.ok(richIds.has('deny-wall'), 'deny-wall ran for deny: true route')
  assert.ok(richIds.has('rewrite-ids'), 'rewrite-ids ran for array rewriteIds fields')
  assert.ok(richReport.checks.every((c) => c.ok))

  // 3) package.json#zenRemoteBridge discovery (without zen-remote.bridge.json)
  const embeddedDir = makeTempDir(t, 'dshzr-chk-embedded-')
  fs.writeFileSync(
    path.join(embeddedDir, 'package.json'),
    JSON.stringify({
      name: 'embedded-bridge-plugin',
      version: '0.5.0',
      zenRemoteBridge: {
        routes: [{ path: '/embedded/info', scope: 'session', methods: ['GET'] }],
      },
    }),
  )
  const embOut = captureStdout()
  assert.equal(await runCli(['bridge', 'check', embeddedDir, '--json'], offlineDeps({ stdout: embOut })), 0)
  const embReport = JSON.parse(embOut.text())
  assert.equal(embReport.ok, true)
  assert.equal(embReport.plugin, 'embedded-bridge-plugin')
})

test('bridge check: supports --policy deny-all, read-only, allow-all, and rejects unknown policy values', async (t) => {
  const { runCli } = await import(MAIN_URL)
  const dir = makeTempDir(t, 'dshzr-policy-')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'policy-demo', version: '0.1.0' }))
  fs.writeFileSync(
    path.join(dir, 'zen-remote.bridge.json'),
    JSON.stringify({
      plugin: 'policy-demo',
      version: '0.1.0',
      routes: [
        { path: '/policy-demo/read', scope: 'session', methods: ['GET'] },
        { path: '/policy-demo/write', scope: 'session', methods: ['POST'], locator: { in: 'json-body', fields: ['sessionId'] } },
      ],
    }),
  )

  for (const [policyMode, expectedPattern] of [
    ['deny-all', /deny-all blocked/u],
    ['read-only', /read-only permitted GET.*read-only blocked POST/u],
    ['allow-all', /allow-all permitted/u],
  ]) {
    const out = captureStdout()
    assert.equal(
      await runCli(['bridge', 'check', dir, '--policy', policyMode, '--json'], offlineDeps({ stdout: out })),
      0,
      `policy=${policyMode} passes`,
    )
    const report = JSON.parse(out.text())
    assert.equal(report.ok, true)
    assert.equal(report.policy, policyMode)
    const policyCheck = report.checks.find((c) => c.id === 'policy-gate')
    assert.ok(policyCheck?.ok)
    assert.match(policyCheck.detail, expectedPattern)
  }

  const badOut = captureStdout()
  assert.equal(
    await runCli(['bridge', 'check', dir, '--policy', 'invalid-mode', '--json'], offlineDeps({ stdout: badOut })),
    1,
  )
  assert.equal(JSON.parse(badOut.text()).ok, false)
})

test('bridge check: validates synthetic adapter fixture and built-in ADAPTERS under 2s', async (t) => {
  const { runCli } = await import(MAIN_URL)
  const { ADAPTERS } = await import(ADAPTERS_URL)

  const entrySource = 'export const routes = ["/synth/data", "/synth/deny"];\n'
  const expectedSurface = createHash('sha256').update(entrySource, 'utf8').digest('hex').slice(0, 16)
  const syntheticAdapter = {
    plugin: 'synthetic-adapter-plugin',
    versions: ['1.0.0'],
    surfaces: { [expectedSurface]: 'v1.0.0 wire surface' },
    backendFiles: ['lib/index.js'],
    surfaceExtractor: {
      entryFile: 'lib/index.js',
      extract: (src) => ({ ok: true, digest: createHash('sha256').update(src, 'utf8').digest('hex').slice(0, 16) }),
    },
    routes: [
      { path: '/synth/data', match: 'exact', methods: ['GET'], locator: { in: 'query', name: 'sessionId' }, requiresSurface: expectedSurface },
      { path: '/synth/static', match: 'prefix', methods: ['GET'], locator: { in: 'query', name: 'sessionId' }, local: true },
      {
        path: '/synth/deny',
        match: 'exact',
        methods: ['POST'],
        locator: { in: 'query', name: 'sessionId' },
        deny: ({ currentSessionId }) => (currentSessionId?.startsWith('zr~') ? 'synth-remote-denied' : undefined),
      },
    ],
  }

  const synthDir = makeTempDir(t, 'dshzr-synth-adapter-')
  fs.mkdirSync(path.join(synthDir, 'lib'), { recursive: true })
  fs.writeFileSync(path.join(synthDir, 'package.json'), JSON.stringify({ name: 'synthetic-adapter-plugin', version: '1.0.0' }))
  fs.writeFileSync(path.join(synthDir, 'lib', 'index.js'), entrySource)

  // Discovery via package.json matching builtInAdapters.
  const synthOut = captureStdout()
  assert.equal(
    await runCli(['bridge', 'check', synthDir, '--json'], offlineDeps({ stdout: synthOut, builtInAdapters: [syntheticAdapter] })),
    0,
  )
  const synthReport = JSON.parse(synthOut.text())
  assert.equal(synthReport.ok, true)
  assert.equal(synthReport.mode, 'adapter')
  assert.ok(synthReport.durationMs < 2000)
  assert.ok(synthReport.checks.some((c) => c.id === 'deny-wall' && c.ok))

  // Surface drift in lib/index.js fails Stage 1 with surface fix hint.
  fs.writeFileSync(path.join(synthDir, 'lib', 'index.js'), 'export const changed = true;\n')
  const driftOut = captureStdout()
  assert.equal(
    await runCli(['bridge', 'check', synthDir, '--json'], offlineDeps({ stdout: driftOut, builtInAdapters: [syntheticAdapter] })),
    1,
  )
  const driftReport = JSON.parse(driftOut.text())
  assert.equal(driftReport.ok, false)
  assert.ok(driftReport.fixes.some((f) => /surfaceExtractor|surfaces/u.test(f)))

  // Real built-in ADAPTERS passed via builtInAdapters.
  assert.ok(ADAPTERS.length > 0, 'expected at least one built-in adapter')
  const realOut = captureStdout()
  assert.equal(
    await runCli(
      ['bridge', 'check', '--adapter', ADAPTERS[0].plugin, '--json'],
      offlineDeps({ stdout: realOut, builtInAdapters: ADAPTERS }),
    ),
    0,
  )
  const realReport = JSON.parse(realOut.text())
  assert.equal(realReport.ok, true)
  assert.equal(realReport.mode, 'adapter')
  assert.equal(realReport.plugin, ADAPTERS[0].plugin)
  assert.ok(realReport.durationMs < 2000, `real adapter check took ${realReport.durationMs}ms`)
  assert.ok(realReport.checks.some((c) => c.id === 'virtual-roundtrip' && c.ok))
  assert.ok(realReport.checks.some((c) => c.id === 'policy-gate' && c.ok))
})

test('bridge check: catches 7+ distinct misconfigurations with actionable fix hints', async (t) => {
  const { runCli } = await import(MAIN_URL)

  async function checkManifest(name, manifestText, pkgObj) {
    const dir = makeTempDir(t, `dshzr-bad-${name}-`)
    if (pkgObj !== undefined) {
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkgObj))
    }
    if (manifestText !== undefined) {
      fs.writeFileSync(path.join(dir, 'zen-remote.bridge.json'), manifestText)
    }
    const out = captureStdout()
    const code = await runCli(['bridge', 'check', dir, '--json'], offlineDeps({ stdout: out }))
    return { code, report: JSON.parse(out.text()) }
  }

  // 1) Forbidden /api/... prefix
  const badPrefix = await checkManifest(
    'prefix',
    JSON.stringify({ plugin: 'bad-prefix', version: '1.0.0', routes: [{ path: '/api/secret', scope: 'session' }] }),
  )
  assert.equal(badPrefix.code, 1)
  assert.equal(badPrefix.report.ok, false)
  assert.ok(badPrefix.report.fixes.some((f) => /\/api/u.test(f)))

  // 2) server locator on session scope
  const badScopeLoc = await checkManifest(
    'scope-loc',
    JSON.stringify({
      plugin: 'bad-scope-loc',
      version: '1.0.0',
      routes: [{ path: '/bad/roster', scope: 'session', locator: { in: 'server', from: 'query', name: 'hostId' } }],
    }),
  )
  assert.equal(badScopeLoc.code, 1)
  assert.ok(badScopeLoc.report.fixes.some((f) => /whole-host|query/u.test(f)))

  // 3) Forbidden requestHeaders (authorization / cookie)
  const badReqHeader = await checkManifest(
    'req-header',
    JSON.stringify({
      plugin: 'bad-header',
      version: '1.0.0',
      routes: [{ path: '/bad/data', scope: 'session', requestHeaders: ['authorization'] }],
    }),
  )
  assert.equal(badReqHeader.code, 1)
  assert.ok(badReqHeader.report.fixes.some((f) => /authorization|x-\*/u.test(f)))

  // 4) Invalid rewriteIds.fields numeric array index
  const badRewrite = await checkManifest(
    'rewrite-index',
    JSON.stringify({
      plugin: 'bad-rewrite',
      version: '1.0.0',
      routes: [{ path: '/bad/list', scope: 'session', rewriteIds: { fields: ['bots.0.sessionId'] } }],
    }),
  )
  assert.equal(badRewrite.code, 1)
  assert.ok(badRewrite.report.fixes.some((f) => /\[\]/u.test(f)))

  // 5) package.json version mismatch vs zen-remote.bridge.json
  const badPkgSync = await checkManifest(
    'pkg-sync',
    JSON.stringify({ plugin: 'sync-plugin', version: '1.0.0', routes: [{ path: '/sync/data', scope: 'session' }] }),
    { name: 'sync-plugin', version: '2.0.0' },
  )
  assert.equal(badPkgSync.code, 1)
  const pkgCheck = badPkgSync.report.checks.find((c) => c.id === 'package-sync')
  assert.equal(pkgCheck?.ok, false)
  assert.ok(badPkgSync.report.fixes.some((f) => /2\.0\.0/u.test(f)))

  // 6a) Malformed JSON
  const badJson = await checkManifest('malformed-json', '{ "plugin": "broken", }')
  assert.equal(badJson.code, 1)
  assert.ok(badJson.report.fixes.some((f) => /JSON/u.test(f)))

  // 6b) Missing manifest
  const missingManifest = await checkManifest('missing', undefined, undefined)
  assert.equal(missingManifest.code, 1)
  assert.ok(missingManifest.report.fixes.some((f) => /bridge init/u.test(f)))

  // 7a) upgrade: true combined with stream: true
  const badUpgradeStream = await checkManifest(
    'upgrade-stream',
    JSON.stringify({
      plugin: 'bad-upgrade',
      version: '1.0.0',
      routes: [{ path: '/bad/ws', scope: 'session', upgrade: true, stream: true }],
    }),
  )
  assert.equal(badUpgradeStream.code, 1)
  assert.ok(badUpgradeStream.report.fixes.some((f) => /upgrade/u.test(f)))

  // 7b) upgrade: true combined with POST
  const badUpgradePost = await checkManifest(
    'upgrade-post',
    JSON.stringify({
      plugin: 'bad-upgrade-post',
      version: '1.0.0',
      routes: [{ path: '/bad/ws', scope: 'session', upgrade: true, methods: ['POST'] }],
    }),
  )
  assert.equal(badUpgradePost.code, 1)
  assert.ok(badUpgradePost.report.fixes.some((f) => /GET/u.test(f)))
})

test('bin/zen-remote.mjs: real subprocess runs bridge init and bridge check offline end-to-end', async (t) => {
  const dir = makeTempDir(t, 'dshzr-bin-bridge-')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'bin-e2e-plugin', version: '0.2.0' }))

  const initRes = await execBin(['bridge', 'init', dir, '--json'], dir)
  assert.equal(initRes.code, 0, `init failed: ${initRes.stderr} ${initRes.stdout}`)
  const initJson = JSON.parse(initRes.stdout)
  assert.equal(initJson.ok, true)
  assert.equal(initJson.plugin, 'bin-e2e-plugin')

  const checkRes = await execBin(['bridge', 'check', dir, '--json'], dir)
  assert.equal(checkRes.code, 0, `check failed: ${checkRes.stderr} ${checkRes.stdout}`)
  const checkJson = JSON.parse(checkRes.stdout)
  assert.equal(checkJson.ok, true)
  assert.ok(checkJson.durationMs < 2000)
})

test('bridge check: supports --manifest, header host locator, upgrade-only manifest, missing adapter, and bilingual human output', async (t) => {
  const { runCli } = await import(MAIN_URL)

  // 1) Explicit --manifest with header host locator while cwd has an unrelated package.json
  const unrelatedCwd = makeTempDir(t, 'dshzr-cwd-')
  fs.writeFileSync(path.join(unrelatedCwd, 'package.json'), JSON.stringify({ name: 'other-pkg', version: '9.9.9' }))
  const manifestDir = makeTempDir(t, 'dshzr-hdr-manifest-')
  const manifestPath = path.join(manifestDir, 'custom-bridge.json')
  fs.writeFileSync(
    manifestPath,
    JSON.stringify({
      plugin: 'hdr-host-plugin',
      version: '0.4.0',
      routes: [
        {
          path: '/hdr-host/status',
          scope: 'server',
          methods: ['GET'],
          locator: { in: 'server', from: 'header', name: 'x-target-host' },
          rewriteIds: { fields: ['sessions[]'] },
        },
      ],
    }),
  )
  const hdrOut = captureStdout()
  assert.equal(
    await runCli(['bridge', 'check', '--manifest', manifestPath, '--json'], offlineDeps({ stdout: hdrOut, cwd: unrelatedCwd })),
    0,
  )
  const hdrReport = JSON.parse(hdrOut.text())
  assert.equal(hdrReport.ok, true)
  assert.equal(hdrReport.plugin, 'hdr-host-plugin')
  assert.ok(hdrReport.checks.some((c) => c.id === 'rewrite-ids' && c.ok))

  // 2) Upgrade-only manifest validates via host validatePluginCall
  const wsDir = makeTempDir(t, 'dshzr-ws-only-')
  fs.writeFileSync(
    path.join(wsDir, 'zen-remote.bridge.json'),
    JSON.stringify({
      plugin: 'ws-only-plugin',
      version: '0.1.0',
      routes: [{ path: '/ws-only/stream', scope: 'session', upgrade: true }],
    }),
  )
  const wsOut = captureStdout()
  assert.equal(await runCli(['bridge', 'check', wsDir, '--json'], offlineDeps({ stdout: wsOut })), 0)
  const wsReport = JSON.parse(wsOut.text())
  assert.equal(wsReport.ok, true)
  assert.ok(wsReport.checks.some((c) => c.id === 'virtual-roundtrip' && c.ok))

  // 3) Unknown --adapter returns exit 1 cleanly
  const badAdapterOut = captureStdout()
  assert.equal(
    await runCli(['bridge', 'check', '--adapter', 'no-such-adapter', '--json'], offlineDeps({ stdout: badAdapterOut, builtInAdapters: [] })),
    1,
  )
  assert.equal(JSON.parse(badAdapterOut.text()).ok, false)

  // 4) Bilingual human-readable output (en has zero Chinese; zh renders Chinese labels & fix hint)
  const enPassOut = captureStdout()
  assert.equal(await runCli(['--lang', 'en', 'bridge', 'check', '--manifest', manifestPath], offlineDeps({ stdout: enPassOut })), 0)
  assert.match(enPassOut.text(), /PASS/u)
  assert.doesNotMatch(enPassOut.text(), /[\u4e00-\u9fff]/u)

  const badDir = makeTempDir(t, 'dshzr-human-zh-')
  fs.writeFileSync(
    path.join(badDir, 'zen-remote.bridge.json'),
    JSON.stringify({ plugin: 'zh-bad', version: '0.1.0', routes: [{ path: '/api/nope', scope: 'session' }] }),
  )
  const zhFailOut = captureStdout()
  assert.equal(await runCli(['--lang', 'zh', 'bridge', 'check', badDir], offlineDeps({ stdout: zhFailOut })), 1)
  assert.match(zhFailOut.text(), /失败/u)
  assert.match(zhFailOut.text(), /修复建议/u)
})

test('bridge CLI hardening: dangling symlink guard, non-object package.json#zenRemoteBridge, [].sessionId rewriteIds, server-header fix hint, and hook-refused policy-gate', async (t) => {
  const { runCli } = await import(MAIN_URL)

  // 1) bridge init refuses to overwrite a dangling symlink without --force, and replaces it with --force.
  const symDir = makeTempDir(t, 'dshzr-dangling-')
  const manifestLink = path.join(symDir, 'zen-remote.bridge.json')
  fs.symlinkSync(path.join(symDir, 'does-not-exist-target.json'), manifestLink)
  const refuseOut = captureStdout()
  assert.equal(
    await runCli(['bridge', 'init', symDir, '--plugin', 'sym-plugin', '--json'], offlineDeps({ stdout: refuseOut })),
    1,
  )
  const refusePayload = JSON.parse(refuseOut.text())
  assert.equal(refusePayload.ok, false)
  assert.equal(refusePayload.error, 'exists')

  const forceOut = captureStdout()
  assert.equal(
    await runCli(['bridge', 'init', symDir, '--plugin', 'sym-plugin', '--force', '--json'], offlineDeps({ stdout: forceOut })),
    0,
  )
  assert.equal(JSON.parse(forceOut.text()).ok, true)
  assert.equal(fs.lstatSync(manifestLink).isFile(), true)

  // 2) Non-object package.json#zenRemoteBridge reports schema error on package.json#zenRemoteBridge (not "no manifest").
  const badPkgDir = makeTempDir(t, 'dshzr-bad-embedded-')
  fs.writeFileSync(
    path.join(badPkgDir, 'package.json'),
    JSON.stringify({ name: 'bad-embed', version: '1.0.0', zenRemoteBridge: ['not-an-object'] }),
  )
  const badPkgOut = captureStdout()
  assert.equal(await runCli(['bridge', 'check', badPkgDir, '--json'], offlineDeps({ stdout: badPkgOut })), 1)
  const badPkgReport = JSON.parse(badPkgOut.text())
  assert.equal(badPkgReport.ok, false)
  assert.match(badPkgReport.source, /package\.json#zenRemoteBridge$/)
  assert.equal(badPkgReport.checks[0].id, 'schema')
  assert.equal(badPkgReport.checks[0].ok, false)

  // 3) bridge check passes on [].sessionId, [][].id, ids[], and items.[].sessionId rewriteIds fields.
  const rwDir = makeTempDir(t, 'dshzr-rw-array-')
  fs.writeFileSync(
    path.join(rwDir, 'zen-remote.bridge.json'),
    JSON.stringify({
      plugin: 'rw-array-plugin',
      version: '1.0.0',
      routes: [{
        path: '/rwa/list',
        scope: 'session',
        methods: ['GET'],
        rewriteIds: { fields: ['[].sessionId', '[][].id', 'ids[]', 'items.[].sessionId'] },
      }],
    }),
  )
  const rwOut = captureStdout()
  assert.equal(await runCli(['bridge', 'check', rwDir, '--json'], offlineDeps({ stdout: rwOut })), 0)
  const rwReport = JSON.parse(rwOut.text())
  assert.equal(rwReport.ok, true)
  assert.ok(rwReport.checks.some((c) => c.id === 'rewrite-ids' && c.ok))

  // 4) server header locator duplicated in requestHeaders gets dedicated fix hint.
  const conflictDir = makeTempDir(t, 'dshzr-hdr-conflict-')
  fs.writeFileSync(
    path.join(conflictDir, 'zen-remote.bridge.json'),
    JSON.stringify({
      plugin: 'hdr-conflict-cli',
      version: '1.0.0',
      routes: [{
        path: '/hc/roster',
        scope: 'server',
        locator: { in: 'server', from: 'header', name: 'x-host-id' },
        requestHeaders: ['x-host-id'],
      }],
    }),
  )
  const conflictOut = captureStdout()
  assert.equal(await runCli(['--lang', 'en', 'bridge', 'check', conflictDir, '--json'], offlineDeps({ stdout: conflictOut })), 1)
  const conflictReport = JSON.parse(conflictOut.text())
  assert.equal(conflictReport.ok, false)
  assert.equal(conflictReport.checks[0].id, 'schema')
  assert.match(conflictReport.checks[0].fix, /locator headers are stripped/i)

  // 5) Adapter whose HTTP routes are all refused by client.request hook does not fail policy-gate spuriously.
  const hookRefusedAdapter = {
    plugin: 'all-hook-refused',
    versions: ['1.0.0'],
    routes: [{ path: '/ahr/act', match: 'exact', methods: ['POST'], locator: { in: 'json-body', fields: ['sessionId'] } }],
    client: {
      request: () => ({ allow: false, reason: 'hook-gated' }),
    },
  }
  const hrOut = captureStdout()
  assert.equal(
    await runCli(
      ['bridge', 'check', '--adapter', 'all-hook-refused', '--policy', 'allow-all', '--json'],
      offlineDeps({ stdout: hrOut, builtInAdapters: [hookRefusedAdapter] }),
    ),
    0,
  )
  const hrReport = JSON.parse(hrOut.text())
  assert.equal(hrReport.ok, true)
  assert.ok(hrReport.checks.some((c) => c.id === 'virtual-roundtrip' && c.ok))
  assert.equal(hrReport.checks.some((c) => c.id === 'policy-gate'), false, 'policy-gate is skipped when no routes forwarded')
})
