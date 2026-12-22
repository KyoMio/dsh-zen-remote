/* dsh-zen-remote · the adapters' PLUGGABILITY contract (PB-11)
 *
 * 用户硬要求：适配器整块移除后不影响其他功能。三项检查钉住它：
 *  ① 以空适配器数组跑一遍插件桥协作全链路——核心转发一个字节都不差；
 *  ② 静态扫描 src 下的全部 ts：`src/adapters/` 之外只有接线文件（src/index.ts）
 *     import `./adapters/index`，且适配器子目录也只有接线文件可以 import（PB-19 起，包括 better-sidebar 的纯函数 surface 抽取器）——
 *     删目录的爆炸半径被钉在接线这一个文件的 import 上；
 *  ③ ADAPTERS 里每个适配器形状合法（versions 非空、路由可规范化）。
 */
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const http = require('node:http')

const SRC = path.join(__dirname, '..', 'src')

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
      } else if (file === 'index.ts') {
        // The wiring may import adapter subdirectory PURE utilities too
        // (PB-19: the better-sidebar surface extractor feeds the surfaces
        // whitelist) — still inside the ONE file whose breakage is the whole
        // delete blast radius.
        continue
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
})

test('BS34-3: core client files stay generic with no hardcoded plugin literals', () => {
  const coreClientFiles = [
    'client/index.tsx',
    'client/effects/remote-session.ts',
    'client/remote-fetch.ts',
    'client-data/remote-status.ts',
    'client/styles/remote-session.css.ts',
    'client/locales.ts',
  ]
  const forbiddenLiterals = ['dsh-better-sidebar', '/sidebar/', 'clues']
  for (const rel of coreClientFiles) {
    const text = fs.readFileSync(path.join(SRC, rel), 'utf8')
    for (const forbidden of forbiddenLiterals) {
      assert.ok(!text.includes(forbidden), `src/${rel} must not contain ${JSON.stringify(forbidden)}`)
    }
  }
})

function scanClientAdapterRuleImports() {
  const entries = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
        entries.push(path.relative(SRC, full).split(path.sep).join('/'))
      }
    }
  }
  walk(path.join(SRC, 'client'))
  walk(path.join(SRC, 'client-data'))
  const indexImporters = []
  const submoduleImporters = []
  for (const file of entries) {
    if (file.startsWith('client/adapter-rules/')) continue
    const text = fs.readFileSync(path.join(SRC, file), 'utf8')
    const specs = [
      ...[...text.matchAll(/from\s+['"]([^'"]*adapter-rules(?:\/[^'"]*)?)['"]/g)].map((m) => m[1]),
      ...[...text.matchAll(/import\(\s*['"]([^'"]*adapter-rules(?:\/[^'"]*)?)['"]\s*\)/g)].map((m) => m[1]),
    ]
    for (const spec of specs) {
      if (/adapter-rules\/index(?:\.[jt]s)?$/.test(spec)) {
        indexImporters.push(file)
      } else {
        submoduleImporters.push(`${file} -> ${spec}`)
      }
    }
  }
  return { indexImporters, submoduleImporters }
}

test('client adapter-rules pluggable: only src/client/index.tsx imports adapter-rules/index.ts and no core file imports submodules', () => {
  const { indexImporters, submoduleImporters } = scanClientAdapterRuleImports()
  assert.deepEqual(
    indexImporters.filter((file) => file !== 'client/index.tsx'),
    [],
    `only src/client/index.tsx may import adapter-rules/index.ts — found: ${indexImporters.join(', ')}`,
  )
  assert.ok(indexImporters.includes('client/index.tsx'), 'src/client/index.tsx must wire CLIENT_ADAPTER_RULES')
  assert.deepEqual(
    submoduleImporters,
    [],
    `no file outside src/client/adapter-rules/ may import adapter-rule submodules — found: ${submoduleImporters.join(', ')}`,
  )
})

test('client adapter-rules pluggable: empty adapterRules runs cleanly with core CSS only and no bridge stamps', async (t) => {
  const { installRemoteApiFetch, setRemoteSessionProbeForTests } = await import(
    '../src/client/remote-fetch.ts?' + Math.random()
  )
  const { installRemoteSessionGuard } = await import('../src/client/effects/remote-session.ts?' + Math.random())
  const { REMOTE_SESSION_CSS } = await import('../src/client/styles/remote-session.css.ts')

  const originalCalls = []
  const fetchHost = {
    location: { href: 'https://app.test/' },
    fetch: async (input, init) => {
      originalCalls.push({ input: String(input), init })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
  }
  setRemoteSessionProbeForTests(() => true)
  const uninstallFetch = installRemoteApiFetch(fetchHost, { adapterRules: [] })
  t.after(() => {
    uninstallFetch()
    setRemoteSessionProbeForTests(undefined)
  })

  await fetchHost.fetch('api/changes.summary?sessionId=zr~aaaa1111~s1&seq=1')
  assert.equal(originalCalls.length, 1)
  assert.equal(originalCalls[0].input, '/_dsh/zen-remote/client/http/changes.summary?sessionId=zr~aaaa1111~s1&seq=1')

  const attrs = new Map()
  const styleProps = new Map()
  const appendedStyles = []
  const root = {
    setAttribute: (name, value) => { attrs.set(name, String(value)) },
    getAttribute: (name) => attrs.get(name) ?? null,
    removeAttribute: (name) => { attrs.delete(name) },
    style: {
      setProperty: (name, value) => { styleProps.set(name, String(value)) },
      removeProperty: (name) => { styleProps.delete(name) },
    },
  }
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const createdWs = []
  class FakeWs extends EventTarget {
    static CONNECTING = 0
    static OPEN = 1
    static CLOSING = 2
    static CLOSED = 3
    constructor(url) {
      super()
      createdWs.push(String(url))
    }
  }
  globalThis.document = {
    documentElement: root,
    body: null,
    head: {
      appendChild: (tag) => { appendedStyles.push(tag) },
    },
    createElement: () => ({
      dataset: {},
      textContent: '',
      remove() {
        const idx = appendedStyles.indexOf(this)
        if (idx >= 0) appendedStyles.splice(idx, 1)
      },
    }),
    querySelectorAll: () => [],
    visibilityState: 'visible',
    addEventListener() {},
    removeEventListener() {},
  }
  globalThis.window = {
    WebSocket: FakeWs,
    location: { href: 'https://app.test/' },
  }
  const effects = new Map()
  const ctx = {
    effect: (producer, label) => { effects.set(label, producer) },
    get: () => undefined,
    sessions: {
      list: {
        getSnapshot: () => ({ byId: { 'zr~aaaa1111~s1': { id: 'zr~aaaa1111~s1', retainedBy: { mainView: 1 } } } }),
        subscribe: () => () => {},
      },
    },
  }
  installRemoteSessionGuard(ctx, [])
  const disposes = []
  for (const producer of effects.values()) disposes.push(producer())
  t.after(() => {
    for (const dispose of disposes) dispose()
    if (prevDoc === undefined) delete globalThis.document
    else Object.defineProperty(globalThis, 'document', prevDoc)
    if (prevWin === undefined) delete globalThis.window
    else Object.defineProperty(globalThis, 'window', prevWin)
  })

  assert.equal(appendedStyles.length, 1, 'only core REMOTE_SESSION_CSS is injected')
  assert.equal(appendedStyles[0].textContent, REMOTE_SESSION_CSS)
  assert.equal(attrs.get('data-zr-remote-session'), '1')
  assert.deepEqual(
    [...attrs.keys()].filter((k) => k.startsWith('data-zr-bridge-')),
    [],
    'no plugin bridge attributes stamped when adapterRules is empty',
  )
  assert.equal(styleProps.size, 0, 'no unbridged note CSS variables set')
  assert.equal(globalThis.window.WebSocket, FakeWs, 'WebSocket is untouched when no wsMatchPath rules exist')
})

test('client adapter-rules pluggable: two concurrent mock adapters isolate stamps, notes, CSS, fetch blocks, and WS guards', async (t) => {
  const { installRemoteApiFetch, setRemoteSessionProbeForTests } = await import(
    '../src/client/remote-fetch.ts?' + Math.random()
  )
  const { installRemoteSessionGuard } = await import('../src/client/effects/remote-session.ts?' + Math.random())
  const { bridgeStampAttribute, getRemoteStatusStore } = await import('../src/client-data/remote-status.ts')

  const mockRuleAlpha = {
    plugin: 'mock-alpha',
    fetchBlockRules: [{
      matchPath: (p) => p.startsWith('/alpha/local/'),
      refusalBody: () => JSON.stringify({ ok: false, error: { code: 'alpha-blocked' } }),
      status: 503,
    }],
    wsMatchPath: (p) => p.startsWith('/alpha/ws/'),
    remoteSessionCss: 'html[data-zr-remote-session="1"] [data-alpha] { display: none; }',
    unbridgedNote: {
      cssVar: '--zr-alpha-note',
      zh: 'alpha 未桥接',
      en: 'alpha not bridged',
    },
  }
  const mockRuleBeta = {
    plugin: 'mock-beta',
    fetchBlockRules: [{
      matchPath: (p) => p.startsWith('/beta/local/'),
      refusalBody: () => JSON.stringify({ ok: false, error: { code: 'beta-blocked' } }),
      status: 503,
    }],
    wsMatchPath: (p) => p.startsWith('/beta/ws/'),
    remoteSessionCss: 'html[data-zr-remote-session="1"] [data-beta] { display: none; }',
    unbridgedNote: {
      cssVar: '--zr-beta-note',
      zh: 'beta 未桥接',
      en: 'beta not bridged',
    },
  }

  // 1) Fetch block rules from both adapters apply concurrently
  const fetchCalls = []
  const fetchHost = {
    location: { href: 'https://app.test/' },
    fetch: async (input) => {
      fetchCalls.push(String(input))
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
  }
  setRemoteSessionProbeForTests(() => true)
  const uninstallFetch = installRemoteApiFetch(fetchHost, { adapterRules: [mockRuleAlpha, mockRuleBeta] })
  t.after(() => {
    uninstallFetch()
    setRemoteSessionProbeForTests(undefined)
  })
  const alphaBlocked = await fetchHost.fetch('/alpha/local/data')
  assert.equal(alphaBlocked.status, 503)
  assert.equal((await alphaBlocked.json()).error.code, 'alpha-blocked')
  const betaBlocked = await fetchHost.fetch('/beta/local/data')
  assert.equal(betaBlocked.status, 503)
  assert.equal((await betaBlocked.json()).error.code, 'beta-blocked')
  assert.equal(fetchCalls.length, 0)

  // 2) Session guard: stamps, notes, CSS, and independent WebSocket blocking
  const attrs = new Map()
  const styleProps = new Map()
  const appendedStyles = []
  const root = {
    setAttribute: (name, value) => { attrs.set(name, String(value)) },
    getAttribute: (name) => attrs.get(name) ?? null,
    removeAttribute: (name) => { attrs.delete(name) },
    style: {
      setProperty: (name, value) => { styleProps.set(name, String(value)) },
      removeProperty: (name) => { styleProps.delete(name) },
    },
  }
  const constructedWs = []
  class FakeWs extends EventTarget {
    static CONNECTING = 0
    static OPEN = 1
    static CLOSING = 2
    static CLOSED = 3
    constructor(url) {
      super()
      this.url = String(url)
      constructedWs.push(this.url)
    }
  }
  const realFetch = globalThis.fetch
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window')
  globalThis.document = {
    documentElement: root,
    body: null,
    head: {
      appendChild: (tag) => { appendedStyles.push(tag) },
    },
    createElement: () => ({
      dataset: {},
      textContent: '',
      remove() {
        const idx = appendedStyles.indexOf(this)
        if (idx >= 0) appendedStyles.splice(idx, 1)
      },
    }),
    querySelectorAll: () => [],
    visibilityState: 'visible',
    addEventListener() {},
    removeEventListener() {},
  }
  globalThis.window = {
    WebSocket: FakeWs,
    location: { href: 'https://app.test/' },
  }
  // Server A bridges only mock-alpha; Server B bridges only mock-beta.
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({
      state: 'online',
      closed: {},
      bridgedPlugins: ['mock-alpha'],
      servers: {
        aaaa1111: { state: 'online', bridgedPlugins: ['mock-alpha'] },
        bbbb2222: { state: 'online', bridgedPlugins: ['mock-beta'] },
      },
    }),
  })

  const SESSION_A = 'zr~aaaa1111~s1'
  const SESSION_B = 'zr~bbbb2222~s2'
  const currentListeners = new Set()
  const uiSession = {
    current: {
      value: { key: SESSION_A },
      subscribe: (listener) => { currentListeners.add(listener); return () => { currentListeners.delete(listener) } },
    },
  }
  const effects = new Map()
  const ctx = {
    effect: (producer, label) => { effects.set(label, producer) },
    get: (name) => (name === 'uiSession' ? uiSession : undefined),
    sessions: {
      list: {
        getSnapshot: () => ({
          byId: {
            [SESSION_A]: { retainedBy: { mainView: 1 } },
            [SESSION_B]: { retainedBy: { mainView: 1 } },
          },
        }),
        subscribe: () => () => {},
      },
    },
  }
  installRemoteSessionGuard(ctx, [mockRuleAlpha, mockRuleBeta])
  const disposes = []
  for (const producer of effects.values()) disposes.push(producer())
  t.after(() => {
    for (const dispose of disposes) dispose()
    globalThis.fetch = realFetch
    if (prevDoc === undefined) delete globalThis.document
    else Object.defineProperty(globalThis, 'document', prevDoc)
    if (prevWin === undefined) delete globalThis.window
    else Object.defineProperty(globalThis, 'window', prevWin)
  })

  assert.equal(appendedStyles.length, 3, 'core CSS plus two adapter stylesheets are injected')
  assert.ok(appendedStyles.some((s) => s.textContent === mockRuleAlpha.remoteSessionCss))
  assert.ok(appendedStyles.some((s) => s.textContent === mockRuleBeta.remoteSessionCss))

  await getRemoteStatusStore().refresh()
  const alphaAttr = bridgeStampAttribute('mock-alpha')
  const betaAttr = bridgeStampAttribute('mock-beta')

  // On Server A: mock-alpha is bridged, mock-beta is unbridged.
  assert.equal(attrs.get(alphaAttr), '1')
  assert.equal(attrs.has(betaAttr), false)
  assert.equal(styleProps.has('--zr-alpha-note'), false)
  assert.equal(styleProps.has('--zr-beta-note'), true)

  new globalThis.window.WebSocket(`wss://app.test/alpha/ws/watch?sessionId=${SESSION_A}`)
  assert.equal(constructedWs.length, 1, 'bridged mock-alpha WS connects')
  new globalThis.window.WebSocket(`wss://app.test/beta/ws/watch?sessionId=${SESSION_A}`)
  assert.equal(constructedWs.length, 1, 'unbridged mock-beta WS is blocked')

  // Switch to Server B: mock-alpha becomes unbridged, mock-beta becomes bridged.
  uiSession.current.value = { key: SESSION_B }
  for (const listener of currentListeners) listener()
  assert.equal(attrs.has(alphaAttr), false)
  assert.equal(attrs.get(betaAttr), '1')
  assert.equal(styleProps.has('--zr-alpha-note'), true)
  assert.equal(styleProps.has('--zr-beta-note'), false)

  new globalThis.window.WebSocket(`wss://app.test/alpha/ws/watch?sessionId=${SESSION_B}`)
  assert.equal(constructedWs.length, 1, 'unbridged mock-alpha WS on Server B is blocked')
  new globalThis.window.WebSocket(`wss://app.test/beta/ws/watch?sessionId=${SESSION_B}`)
  assert.equal(constructedWs.length, 2, 'bridged mock-beta WS on Server B connects')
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
  }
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
