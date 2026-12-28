/* dsh-zen-remote · the better-sidebar adapter (PB-12, widened to 0.26.0 by PB-15)
 *
 * Drives the BUILT lib/adapters/* + the framework halves over real
 * sockets. Layers:
 *  1. the METHOD TABLE vs the plugin's OWN source: every method name the
 *     0.25.0 AND 0.26.0 builds dispatch must appear in the table — the
 *     table must cover exactly the union (skip with a note when
 *     /tmp/bs-versions/ is not on this machine);
 *  2. the client half over a fake host + fake relay: one read, one write,
 *     a rootSessionId call, settings staying local, open.external and
 *     sidechat refusing, an unknown method refusing, cwd stripped from the
 *     loopback query, and the three response rewrites;
 *  3. the server half: cwd stripped before the loopback; the html route's
 *     CSP header riding through; upload bytes verbatim; bundle forever
 *     local.
 */
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const http = require('node:http')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { createCleanupStack } = require('./helpers/cleanup.cjs')
const {
  waitFor,
  startFakeHost: createFakeHost,
  createMemoryRelayClient,
} = require('./helpers/plugin-bridge-harness.cjs')

/** Scratch space for the server-side share store — OUTSIDE the repository
 * (a store file in the repo root once landed in the commit staging by
 * accident; PB-13 fix). */
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-zen-remote-bs-'))
process.on('exit', () => { try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }) } catch { /* best effort */ } })

const importLib = async (name) => import(pathToFileURL(path.join(__dirname, '..', 'lib', name)).href)

const SERVER_ID = 'abcd1234'
const virtual = (id) => `zr~${SERVER_ID}~${id}`

// ---- 1. PB-18: the surface extractor — same wire, same digest ----------------

test('PB-18: extractBetterSidebarSurface is deterministic and groups synthetic sources by wire surface', async () => {
  const methodsMod = await importLib('adapters/dsh-better-sidebar/methods.js')
  const mod = await importLib('adapters/dsh-better-sidebar/surface.js')
  const methodEntries = Object.keys(methodsMod.SIDEBAR_METHODS).slice(0, 48).map((name) => `  "${name}": async () => {},`).join('\n')
  const baseSource = `const api = {\n${methodEntries}\n}\nregister("/sidebar/api", "/sidebar/file");\n`
  const patchPerfVariant = `/* perf tweak without route literals */\n${baseSource}\n// comment`
  const nextGenVariant = `${baseSource}\nregister("/sidebar/sidechat-image");\n`

  const surfaceA = mod.extractBetterSidebarSurface(baseSource)
  assert.deepEqual(mod.extractBetterSidebarSurface(baseSource), surfaceA, 'extraction is deterministic')
  assert.equal(mod.surfaceLooksHealthy(surfaceA), true, 'synthetic source meets healthy method and route thresholds')

  assert.equal(
    mod.betterSidebarSurfaceDigest(surfaceA),
    mod.betterSidebarSurfaceDigest(mod.extractBetterSidebarSurface(patchPerfVariant)),
    'wire-identical non-route edits share a digest',
  )
  assert.notEqual(
    mod.betterSidebarSurfaceDigest(surfaceA),
    mod.betterSidebarSurfaceDigest(mod.extractBetterSidebarSurface(nextGenVariant)),
    'adding a new route literal changes the surface digest',
  )
  assert.equal(mod.surfaceLooksHealthy(mod.extractBetterSidebarSurface('')), false)
})

// ---- PB-19: the surfaces whitelist — version unlisted, wire surface known ------

test('PB-19: an unlisted version registers through its surface digest; a miss, an unknown digest and the plain two-argument call refuse', async () => {
  const core = await importLib('plugin-adapter-core.js')
  const adaptersMod = await importLib('adapters/index.js')
  const raw = adaptersMod.ADAPTERS.find((entry) => entry.plugin === 'dsh-better-sidebar')
  // The literal the adapter pins as the 0.28.1 generation.
  assert.equal(typeof raw.surfaces['65a0acaeb56f87d9'], 'string', 'the 0.28.1 generation is whitelisted')

  // A hypothetical wire-identical future release: outside `versions`, inside
  // the surface whitelist → it registers with the INSTALLED version and the
  // usual route-table digest (version included), so two machines on the same
  // unlisted release still agree at compareBridges time.
  const normalized = core.normalizeAdapter(raw, '0.29.0', { surfaceDigest: '65a0acaeb56f87d9' })
  assert.equal(normalized.declaration.version, '0.29.0')
  assert.equal(normalized.digest, core.adapterDigestOf('dsh-better-sidebar', '0.29.0', normalized.routes))

  // A digest the table does not list refuses — the deadbeef probe — and so
  // does a call that offers no digest at all (the two-argument form).
  assert.throws(() => core.normalizeAdapter(raw, '0.29.0', { surfaceDigest: 'deadbeefdeadbeef' }), /not among the adapter's versions/)
  assert.throws(() => core.normalizeAdapter(raw, '0.29.0'), /not among the adapter's versions/)

  // Listed versions register exactly as before: a table full of keys the
  // installed version does not hash to never disturbs the normal path —
  // here a key NO listed version hashes to.
  const noised = { ...raw, surfaces: { ...raw.surfaces, abcdef0123456789: 'a key no version hashes to' } }
  const listed = core.normalizeAdapter(noised, '0.25.0', { surfaceDigest: 'd383e5af5b95e456' })
  assert.equal(listed.declaration.version, '0.25.0')
  assert.equal(listed.digest, core.adapterDigestOf('dsh-better-sidebar', '0.25.0', listed.routes))
  // PB-27: a LISTED version without the digest refuses closed the moment the
  // adapter declares generation-gated routes — the wiring must never bridge
  // half a surface because the extraction step failed silently.
  assert.throws(() => core.normalizeAdapter(noised, '0.25.0'), /requiresSurface/)
  // Fail-closed whitelist closure: a listed version whose extracted surface
  // digest is not whitelisted in `surfaces` must also throw rather than
  // silently dropping the gated routes.
  assert.throws(() => core.normalizeAdapter(raw, '0.34.0-alpha.0', { surfaceDigest: 'deadbeefdeadbeef' }), /surfaces/)
  assert.throws(() => core.normalizeAdapter(raw, '0.25.0', { surfaceDigest: 'deadbeefdeadbeef' }), /surfaces/)
})

test('PB-15: the 0.26.0 additions carry the right dispositions; both versions normalize; /sidebar/write is declared', async () => {
  const adapterMod = await importLib('adapters/dsh-better-sidebar/methods.js')
  const specOf = (name) => adapterMod.SIDEBAR_METHODS[name]
  // fs.readPage: a paged read, session-scoped like the fs.read family
  // (0.26.0 lib/index.js:7332-7338) — no rewrite (the answer is file text).
  assert.deepEqual({ ...specOf('fs.readPage') }, { kind: 'read', sessionField: 'sessionId' })
  // sidechat.dequeue / sidechat.model: child-scoped writes
  // (0.26.0 lib/index.js:6206, 6229).
  assert.deepEqual({ ...specOf('sidechat.dequeue') }, { kind: 'write', sessionField: 'childId' })
  assert.deepEqual({ ...specOf('sidechat.model') }, { kind: 'write', sessionField: 'childId' })
  // sidechat.models: the model catalog, NO session field → local, the
  // settings.* precedent (0.26.0 lib/index.js:6228).
  assert.deepEqual({ ...specOf('sidechat.models') }, { kind: 'read', local: true })

  // Both versions register: normalizeAdapter refuses an installed version
  // outside `versions`, so each list entry must normalize clean. 0.30.1 and
  // 0.33.0 are wire-identical to 0.30.0 (same `394de9f588d37092` surface
  // digest).
  const { adapter, rawAdapter } = await loadAdapter()
  assert.equal(rawAdapter.defaultConsent, true, 'dsh-better-sidebar adapter defaults whole-machine consent ON')
  assert.equal(adapter.defaultConsent, true)
  assert.deepEqual(adapter.versions, ['0.25.0', '0.26.0', '0.26.1', '0.28.0-alpha.0', '0.28.0', '0.28.1', '0.28.2', '0.30.0', '0.30.1', '0.33.0', '0.34.0-alpha.0', '0.34.0-alpha.4', '0.34.0', '0.34.1', '0.35.0', '0.35.1', '0.36.0', '0.37.0'])
  for (const version of ['0.25.0', '0.26.0', '0.26.1', '0.28.0-alpha.0', '0.28.0', '0.28.1', '0.28.2', '0.30.0', '0.30.1', '0.33.0', '0.34.0-alpha.0', '0.34.0-alpha.4', '0.34.0', '0.34.1', '0.35.0', '0.35.1', '0.36.0', '0.37.0']) {
    const core = await importLib('plugin-adapter-core.js')
    const adaptersMod = await importLib('adapters/index.js')
    const raw = adaptersMod.ADAPTERS.find((entry) => entry.plugin === 'dsh-better-sidebar')
    const normalized = core.normalizeAdapter(raw, version, { surfaceDigest: SURFACE_DIGEST_BY_VERSION[version] })
    assert.equal(normalized.plugin, 'dsh-better-sidebar', `${version} normalizes`)
  }

  // The raw text-write route (0.26.0 lib/index.js:7875-7919): exact, POST,
  // the session id rides the query, 10 MiB — headroom over the plugin's
  // own 8 MiB WRITE_BODY_GUARD_BYTES, under the relay's 500 MiB.
  const write = adapter.routes.find((route) => route.path === '/sidebar/write')
  assert.ok(write !== undefined, '/sidebar/write is declared')
  assert.equal(write.match, 'exact')
  assert.deepEqual(write.methods, ['POST'])
  assert.deepEqual(write.locator, { in: 'query', name: 'sessionId' })
  assert.equal(write.maxBody, 10 * 1024 * 1024)
  assert.equal(write.local, false, 'it forwards — that is its whole point')
  assert.equal(write.upgrade, false)
})

// ---- shared fixtures -----------------------------------------------------------

/** Minimal RFC 6455 helpers (text frames only): the unmasked server-frame
 * encoder and the masked client-frame decoder — the same shapes the e2e
 * file uses, kept local so this file stays dependency-free. */
function wsEncodeText(text) {
  const payload = Buffer.from(text, 'utf8')
  const length = payload.length
  let head
  if (length < 126) {
    head = Buffer.from([0x81, length])
  } else if (length < 65536) {
    head = Buffer.alloc(4)
    head[0] = 0x81
    head[1] = 126
    head.writeUInt16BE(length, 2)
  } else {
    head = Buffer.alloc(10)
    head[0] = 0x81
    head[1] = 127
    head.writeBigUInt64BE(BigInt(length), 2)
  }
  return Buffer.concat([head, payload])
}
function wsDecodeClientFrame(chunk) {
  if (chunk.length < 2) return null
  const opcode = chunk[0] & 0x0f
  const masked = (chunk[1] & 0x80) !== 0
  let length = chunk[1] & 0x7f
  let offset = 2
  if (length === 126) {
    if (chunk.length < 4) return null
    length = chunk.readUInt16BE(2)
    offset = 4
  } else if (length === 127) {
    if (chunk.length < 10) return null
    length = Number(chunk.readBigUInt64BE(2))
    offset = 10
  }
  const mask = masked ? chunk.subarray(offset, offset + 4) : null
  if (masked) offset += 4
  const payload = chunk.subarray(offset, offset + length)
  if (masked) {
    for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4]
  }
  return { opcode, text: payload.toString('utf8') }
}

// PB-27: the generation gate makes the surface digest mandatory input for
// EVERY normalize — the wiring computes it even for listed versions, so the
// tests do the same. The map mirrors the adapter's own surfaces table; it
// stays here, keyed by version, so a normalized fixture cannot silently
// pass a digest of the wrong generation.
const SURFACE_DIGEST_BY_VERSION = {
  '0.25.0': 'd383e5af5b95e456',
  '0.26.0': '96465143373a31a7',
  '0.26.1': '96465143373a31a7',
  '0.28.0-alpha.0': '6ed29a896101e681',
  '0.28.0': '6ed29a896101e681',
  '0.28.1': '65a0acaeb56f87d9',
  '0.28.2': '65a0acaeb56f87d9',
  '0.30.0': '394de9f588d37092',
  '0.30.1': '394de9f588d37092',
  '0.33.0': '394de9f588d37092',
  '0.34.0-alpha.0': '4988812a1d408484',
  '0.34.0-alpha.4': '3a32d16ca2975659',
  '0.34.0': '7614a30a431915da',
  '0.34.1': '7614a30a431915da',
  '0.35.0': '7614a30a431915da',
  '0.35.1': '7614a30a431915da',
  '0.36.0': '2a00a0507b8e4e25',
  '0.37.0': '2a00a0507b8e4e25',
}

async function loadAdapter(version = '0.25.0') {
  const adaptersMod = await importLib('adapters/index.js')
  const core = await importLib('plugin-adapter-core.js')
  const adapter = adaptersMod.ADAPTERS.find((entry) => entry.plugin === 'dsh-better-sidebar')
  assert.ok(adapter !== undefined, 'the adapter is registered')
  return { adapter: core.normalizeAdapter(adapter, version, { surfaceDigest: SURFACE_DIGEST_BY_VERSION[version] }), rawAdapter: adapter }
}

async function startFakeHost() {
  const host = await createFakeHost({ local: 0, localWs: 0, localSidechat: 0, localHeaders: [] }, (raw, hits) => {
    raw.register({
      kind: 'prefix', path: '/sidebar/api',
      handler: async (req, res) => {
        hits.local += 1
        hits.localHeaders.push({ pathname: req.url, panelSession: req.headers['x-zen-remote-panel-session'] })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, value: { local: true } }))
      },
    })
    raw.register({
      kind: 'prefix', path: '/sidebar/bundle',
      handler: async (req, res) => {
        hits.local += 1
        res.writeHead(200, { 'content-type': 'text/javascript' })
        res.end('/* bundle */')
      },
    })
    raw.upgrades.set('/sidebar/ws/fs-watch', {
      path: '/sidebar/ws/fs-watch',
      handler: (req, socket) => {
        hits.localWs += 1
        const key = req.headers['sec-websocket-key']
        const accept = key === undefined
          ? 'invalid'
          : require('node:crypto').createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
      },
    })
    raw.upgrades.set('/sidebar/ws/sidechat', {
      path: '/sidebar/ws/sidechat',
      handler: (req, socket) => {
        hits.localSidechat += 1
        const key = req.headers['sec-websocket-key']
        const accept = key === undefined
          ? 'invalid'
          : require('node:crypto').createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
        socket.on('data', (chunk) => {
          const frame = wsDecodeClientFrame(chunk)
          if (frame === null || frame.opcode !== 0x1) return
          const message = JSON.parse(frame.text)
          socket.write(wsEncodeText(JSON.stringify({ local: true, watched: message.threadIds ?? [] })))
        })
      },
    })
  })
  host.registerLocalPlugin()
  return host
}

const fakeRelayClient = ({ failSends = false } = {}) => createMemoryRelayClient({ withTunnel: true, failSends })

async function installedIntercept(host, relay, adapter, { currentSession } = {}) {
  const mod = await importLib('plugin-route-intercept.js')
  const bridgeMod = await importLib('plugin-bridge.js')
  const registry = bridgeMod.createBridgeRegistry()
  registry.registerNormalized(adapter.declaration)
  return mod.installPluginRouteIntercept({
    webServer: host.raw,
    registry,
    relay,
    getServerId: () => SERVER_ID,
    getStatus: () => bridgeMod.compareBridges(registry.list(), { 'dsh-better-sidebar': { version: adapter.declaration.version, digest: adapter.digest, serverScopeConsent: true } }, true),
    adapters: [adapter],
    getCurrentSession: () => currentSession,
  })
}

// ---- 2. the client half --------------------------------------------------------

test('PB-12 client: a read and a write forward with real ids; settings stays local; open.external refuses for a remote panel', async () => {
  const host = await startFakeHost()
  const relay = fakeRelayClient()
  const { adapter } = await loadAdapter()
  const handle = await installedIntercept(host, relay, adapter, { currentSession: virtual('session-a') })
  try {
    // A READ: fs.tree with a virtual sessionId AND a client cwd (stripped
    // server-side; the client half forwards it — the SERVER test proves
    // the strip).
    const read = await host.get('/sidebar/api/fs.tree', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: virtual('session-a'), cwd: '/home/me/leaked', path: 'src' }),
    })
    assert.equal(read.status, 200)
    assert.equal(relay.forwarded.length, 1)
    const readBody = JSON.parse(relay.forwarded[0].body)
    assert.equal(readBody.sessionId, 'session-a', 'the id arrived REAL')
    assert.equal(relay.forwarded[0].path, '/sidebar/api/fs.tree')

    // A WRITE: git.commit with only the session field.
    await host.get('/sidebar/api/git.commit', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: virtual('session-a'), message: 'ship' }),
    })
    assert.equal(relay.forwarded.length, 2)
    assert.equal(JSON.parse(relay.forwarded[1].body).message, 'ship')

    // A rootSessionId call forwards the same way.
    await host.get('/sidebar/api/subagents.live', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rootSessionId: virtual('session-a') }),
    })
    assert.equal(relay.forwarded.length, 3)
    assert.equal(JSON.parse(relay.forwarded[2].body).rootSessionId, 'session-a')

    // settings.get carries no session field → nothing located → LOCAL.
    const settings = await host.get('/sidebar/api/settings.get', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    })
    assert.deepEqual(await settings.json(), { ok: true, value: { local: true } })
    assert.equal(host.hits.local, 1)
    assert.equal(relay.forwarded.length, 3, 'settings never left the machine')

    // sidechat.start FORWARDS now (PB-13): the child session inherits the
    // parent's share via meta.parentSession, so it crosses like everything
    // else — and its answer's childId comes back virtual (asserted in the
    // closed-loop test below).
    await host.get('/sidebar/api/sidechat.start', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: virtual('session-a'), question: 'hi' }),
    })
    assert.equal(relay.forwarded.length, 4)
    assert.equal(relay.forwarded[3].path, '/sidebar/api/sidechat.start')
    assert.equal(JSON.parse(relay.forwarded[3].body).sessionId, 'session-a')
    assert.equal(host.hits.local, 1, 'sidechat no longer falls to the local plugin')

    // open.external refuses when the CURRENT session is remote (deny hook).
    const openRemote = await host.get('/sidebar/api/open.external', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'reveal', path: '/etc' }),
    })
    assert.equal(openRemote.status, 503)
    assert.equal((await openRemote.json()).error.reason, 'remote-open-unsupported')
    assert.equal(host.hits.local, 1)

    // …and stays LOCAL when the current session is a local one.
    handle.uninstall()
    const localHandle = await installedIntercept(host, relay, adapter, { currentSession: 'session-local' })
    const openLocal = await host.get('/sidebar/api/open.external', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'reveal', path: '/etc' }),
    })
    assert.deepEqual(await openLocal.json(), { ok: true, value: { local: true } })
    assert.equal(host.hits.local, 2, 'the local open.external reached the local plugin')

    // A LOCAL session's sidechat.start stays local too (PB-13 fix's direct
    // assertion): the plain id locates to nothing remote, the local
    // handler answers, the relay sees nothing.
    const forwardedBeforeLocalSidechat = relay.forwarded.length
    const localSidechat = await host.get('/sidebar/api/sidechat.start', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'session-local', question: 'hi' }),
    })
    assert.deepEqual(await localSidechat.json(), { ok: true, value: { local: true } })
    assert.equal(host.hits.local, 3, 'the local sidechat reached the local plugin')
    assert.equal(relay.forwarded.length, forwardedBeforeLocalSidechat, 'the local sidechat never left the machine')

    // A LOCAL session's WebSocket lands on the LOCAL upgrade handler —
    // the tunnel never opens (PB-13 fix's direct assertion).
    const forwardedBefore = relay.forwarded.length
    const localWs = new WebSocket(`ws://127.0.0.1:${host.port}/sidebar/ws/fs-watch?sessionId=session-local`)
    const wsOutcome = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve('timeout'), 3000)
      localWs.addEventListener('open', () => { clearTimeout(timer); resolve('open') })
      localWs.addEventListener('error', () => { clearTimeout(timer); resolve('error') })
    })
    assert.equal(wsOutcome, 'open', 'the local upgrade answered 101 from the LOCAL handler')
    assert.equal(host.hits.localWs, 1, 'the LOCAL upgrade handler ran')
    localWs.close()
    await waitFor(() => localWs.readyState >= WebSocket.CLOSING, 1000)
    assert.equal(relay.forwarded.length, forwardedBefore, 'no tunnel ever opened for the local session')
    localHandle.uninstall()
  } finally {
    handle.uninstall()
    await host.stop()
  }
})

test('PB-12 client: an unknown method refuses; a duplicated query id refuses', async () => {
  const host = await startFakeHost()
  const relay = fakeRelayClient()
  const { adapter } = await loadAdapter()
  const handle = await installedIntercept(host, relay, adapter)
  try {
    // A method the 0.25.1-era plugin grew but the 0.25.0 table lacks.
    const unknown = await host.get('/sidebar/api/git.rebase-interactive', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: virtual('session-a') }),
    })
    assert.equal(unknown.status, 503)
    assert.equal((await unknown.json()).error.reason, 'adapter-method-unknown')
    assert.equal(host.hits.local, 0, 'the unknown method never reached the local plugin')

    // The file route with a duplicated sessionId → bad-query, no forward.
    const dupe = await host.get(`/sidebar/file?sessionId=${encodeURIComponent(virtual('a'))}&sessionId=${encodeURIComponent(virtual('b'))}&path=x`)
    assert.equal(dupe.status, 503)
    assert.equal((await dupe.json()).error.reason, 'bad-query')
    assert.equal(relay.forwarded.length, 0)

    // The archive download forwards as a plain GET with the rewritten id.
    const archive = await host.get(`/sidebar/archive?sessionId=${encodeURIComponent(virtual('session-a'))}&id=ar-1`)
    assert.equal(archive.status, 200)
    assert.equal(relay.forwarded.length, 1)
    assert.equal(relay.forwarded[0].path, '/sidebar/archive')
    assert.equal(relay.forwarded[0].query, 'sessionId=session-a&id=ar-1', 'the id arrived REAL, the task id untouched')

    // The bundle chunks are LOCAL forever: a virtual id in the query does
    // not matter — the local handler serves, the relay never sees it.
    const bundle = await host.get(`/sidebar/bundle/chunk-1.js?sessionId=${encodeURIComponent(virtual('session-a'))}`)
    assert.equal(bundle.status, 200)
    assert.equal(await bundle.text(), '/* bundle */')
    assert.equal(host.hits.local, 1, 'the local bundle handler served it')
    assert.equal(relay.forwarded.length, 1, 'nothing extra left for the relay')
  } finally {
    handle.uninstall()
    await host.stop()
  }
})

test('PB-12 client: the three response rewrites — session.cwd, subagents.live keys, workflows.list rows', async () => {
  const host = await startFakeHost()
  const relay = fakeRelayClient()
  const { adapter } = await loadAdapter()
  const handle = await installedIntercept(host, relay, adapter)
  try {
    // session.cwd echoes the request's sessionId (lib/index.js:6327).
    // Every /sidebar/api success rides writeOk's {ok:true, value} envelope
    // (lib/index.js:889-896) — the fakes below use the REAL wire shape
    // (2026-10-13 fix: the adapter used to miss the id inside the envelope).
    relay.answer('/sidebar/api/session.cwd', {
      status: 200, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ok: true, value: { sessionId: 'session-a', cwd: '/srv/proj', root: 'proj', parent: null } }),
    })
    const cwd = await host.get('/sidebar/api/session.cwd', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: virtual('session-a') }),
    })
    assert.deepEqual(await cwd.json(), { ok: true, value: { sessionId: virtual('session-a'), cwd: '/srv/proj', root: 'proj', parent: null } }, 'the envelope survives, the id inside is VIRTUAL')

    // subagents.live keys the map BY session id (lib/index.js:4513).
    relay.answer('/sidebar/api/subagents.live', {
      status: 200, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ok: true, value: { live: { 'session-a': { running: true }, 'session-child': { text: 'hi' } } } }),
    })
    const live = await host.get('/sidebar/api/subagents.live', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rootSessionId: virtual('session-a') }),
    })
    const liveBody = await live.json()
    assert.deepEqual(Object.keys(liveBody.value.live).sort(), [virtual('session-child'), virtual('session-a')].sort(), 'every key came back VIRTUAL')

    // workflows.list rows carry originSessionId + members[].childId
    // (lib/index.js:4666, 4686).
    relay.answer('/sidebar/api/workflows.list', {
      status: 200, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ok: true, value: {
        runs: [{
          runId: 'r1', originSessionId: 'session-child', status: 'running',
          phases: [{ title: 'p', members: [{ seq: 1, label: '#1', childId: 'session-grandchild' }] }],
        }],
      } }),
    })
    const workflows = await host.get('/sidebar/api/workflows.list', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rootSessionId: virtual('session-a') }),
    })
    const workflowsBody = await workflows.json()
    assert.equal(workflowsBody.value.runs[0].originSessionId, virtual('session-child'))
    assert.equal(workflowsBody.value.runs[0].phases[0].members[0].childId, virtual('session-grandchild'))

    // teams.taskCreate is NOT rewritten (its answer carries no session id).
    relay.answer('/sidebar/api/teams.taskCreate', {
      status: 200, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ok: true, value: { id: 't1', subject: 'x' } }),
    })
    const teams = await host.get('/sidebar/api/teams.taskCreate', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rootSessionId: virtual('session-a'), subject: 'x' }),
    })
    assert.deepEqual(await teams.json(), { ok: true, value: { id: 't1', subject: 'x' } }, 'untouched')
  } finally {
    handle.uninstall()
    await host.stop()
  }
})

// ---- 3. the server half --------------------------------------------------------

async function startServerSide({ consent = true, loopbackHits, loopbackHeaders, parentOf, adapterVersion = '0.25.0' } = {}) {
  const relayServerMod = await importLib('relay-server.js')
  const shareStoreMod = await importLib('share-store.js')
  const store = shareStoreMod.createShareStore({ file: path.join(TMP_ROOT, `srv-${Math.random().toString(36).slice(2)}.json`), idleHours: 48 })
  store.share('session-a')
  const loopback = {
    cookieHeader: async () => 'dsh-auth=t',
    request: async (method, path, query, headers, body, signal) => {
      const chunks = []
      if (body !== undefined && body !== null) {
        await new Promise((resolve, reject) => {
          body.on('data', (c) => chunks.push(c))
          body.on('end', resolve)
          body.on('error', reject)
          signal?.addEventListener('abort', () => { try { body.destroy() } catch { /* gone */ } })
        })
      }
      loopbackHits.push({ method, path, query, body: Buffer.concat(chunks).toString('utf8') })
      return {
        status: 200,
        contentType: 'application/json',
        contentLength: undefined,
        cacheControl: undefined,
        extraHeaders: loopbackHeaders ?? {},
        stream: (await import('node:stream')).Readable.from([JSON.stringify({ ok: true })]),
      }
    },
  }
  const { adapter } = await loadAdapter(adapterVersion)
  const bridgeMod = await importLib('plugin-bridge.js')
  const registry = bridgeMod.createBridgeRegistry()
  registry.registerNormalized(adapter.declaration)
  const handler = relayServerMod.createRelayHandler({
    secret: 's'.repeat(64),
    store,
    // The ancestor walk (PB-13): a sidechat child inherits its parent's
    // share through this chain.
    ...(parentOf !== undefined ? { parentOf } : {}),
    gateway: { invoke: async () => { throw new Error('no') }, stream: async () => { throw new Error('no') } },
    pluginBridge: {
      registry,
      getConsent: () => (consent ? { 'dsh-better-sidebar': true } : {}),
      loopback,
      adapters: [adapter],
    },
  })
  const server = http.createServer((req, res) => { handler(req, res).catch(() => { try { res.destroy() } catch { /* gone */ } }) })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    loopbackHits,
    pluginPost: (pluginPath, query, { method = 'POST', body } = {}) =>
      fetch(`http://127.0.0.1:${port}/_dsh/zen-remote/relay/v1/plugin`, {
        method: 'POST',
        headers: {
          'x-zen-remote-secret': 's'.repeat(64),
          'x-zen-remote-via': 'gateway',
          'x-zen-remote-role': 'desktop-client',
          'x-zen-remote-device': 'dev-1',
          'x-zr-plugin': 'dsh-better-sidebar',
          'x-zr-plugin-version': adapter.declaration.version,
          'x-zr-plugin-digest': adapter.digest,
          'x-zr-path': pluginPath,
          'x-zr-query': query ?? '',
          'x-zr-method': method,
          ...(body !== undefined ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) } : {}),
        },
        ...(body !== undefined ? { body } : {}),
      }),
    stop: () => new Promise((done) => { server.closeAllConnections(); server.close(done) }),
  }
}

test('PB-12 server: the cwd is stripped from the api body AND the file/upload query before the loopback', async () => {
  const loopbackHits = []
  const server = await startServerSide({ loopbackHits })
  try {
    // The api body's cwd goes; everything else stays.
    const api = await server.pluginPost('/sidebar/api/fs.tree', '', {
      body: JSON.stringify({ sessionId: 'session-a', cwd: '/home/me/leaked', path: 'src' }),
    })
    assert.equal(api.status, 200)
    assert.equal(loopbackHits.length, 1)
    const apiBody = JSON.parse(loopbackHits[0].body)
    assert.equal(apiBody.cwd, undefined, 'the body cwd was stripped')
    assert.equal(apiBody.sessionId, 'session-a')
    assert.equal(apiBody.path, 'src')

    // The file route's query cwd goes; sessionId and path stay.
    const file = await server.pluginPost('/sidebar/file', `sessionId=session-a&path=p.png&cwd=${encodeURIComponent('/home/me/leaked')}`, { method: 'GET' })
    assert.equal(file.status, 200)
    assert.equal(loopbackHits.length, 2)
    assert.equal(loopbackHits[1].query.includes('cwd='), false, 'the query cwd was stripped')
    assert.ok(loopbackHits[1].query.includes('sessionId=session-a'))
    assert.ok(loopbackHits[1].query.includes('path=p.png'))

    // The upload route's query cwd goes too.
    const upload = await server.pluginPost('/sidebar/upload', `sessionId=session-a&dir=assets&relativePath=a.png&cwd=${encodeURIComponent('/leaked')}`, { body: Buffer.from([1, 2, 3]).toString('binary') })
    assert.equal(upload.status, 200)
    assert.equal(loopbackHits.length, 3)
    assert.equal(loopbackHits[2].query.includes('cwd='), false)

    // The raw text-write route (0.26.0's /sidebar/write): same strip, the
    // text body crossing verbatim (PB-15).
    const write = await server.pluginPost('/sidebar/write', `sessionId=session-a&path=notes.md&cwd=${encodeURIComponent('/leaked')}`, { body: 'the document text' })
    assert.equal(write.status, 200)
    assert.equal(loopbackHits.length, 4)
    assert.equal(loopbackHits[3].query.includes('cwd='), false, 'the write route\u2019s query cwd was stripped')
    assert.ok(loopbackHits[3].query.includes('sessionId=session-a'))
    assert.ok(loopbackHits[3].query.includes('path=notes.md'))
    assert.equal(loopbackHits[3].body, 'the document text', 'the text body arrived verbatim')
  } finally {
    await server.stop()
  }
})

test('0.28.0-alpha.0 / 0.28.0: git.graph is a session-scoped read; changes.ops drops `wait` (and cwd) before the loopback', async () => {
  const adapterMod = await importLib('adapters/dsh-better-sidebar/methods.js')
  assert.deepEqual({ ...adapterMod.SIDEBAR_METHODS['git.graph'] }, { kind: 'read', sessionField: 'sessionId' })
  // 0.28.1: git.history rides the same shape (lib/index.js:8986) — paged
  // git-log companion, session-scoped read.
  assert.deepEqual({ ...adapterMod.SIDEBAR_METHODS['git.history'] }, { kind: 'read', sessionField: 'sessionId' })
  const loopbackHits = []
  const server = await startServerSide({ loopbackHits })
  try {
    // A primed changes.ops long-poll: the backend would park it 25 s, past
    // the relay's 15 s header wait — the server hook strips `wait`.
    const ops = await server.pluginPost('/sidebar/api/changes.ops', '', {
      body: JSON.stringify({ sessionId: 'session-a', afterSeq: 7, wait: true }),
    })
    assert.equal(ops.status, 200)
    const opsBody = JSON.parse(loopbackHits[0].body)
    assert.equal(opsBody.wait, undefined, 'wait was stripped')
    assert.equal(opsBody.afterSeq, 7, 'the cursor survives')
    assert.equal(opsBody.sessionId, 'session-a')
    // `wait` on any OTHER method is not ours to touch.
    const graph = await server.pluginPost('/sidebar/api/git.graph', '', {
      body: JSON.stringify({ sessionId: 'session-a', branch: 'main', wait: true, cwd: '/leaked' }),
    })
    assert.equal(graph.status, 200)
    const graphBody = JSON.parse(loopbackHits[1].body)
    assert.equal(graphBody.wait, true, 'only changes.ops loses wait')
    assert.equal(graphBody.cwd, undefined, 'cwd still stripped')
    assert.equal(graphBody.branch, 'main')
  } finally {
    await server.stop()
  }
})

test('PB-27 finding 1: the server hook refuses every clues.* call and the four share routes BEFORE the loopback — the boundary a sub-client cannot bypass', async () => {
  const loopbackHits = []
  const server = await startServerSide({ loopbackHits, adapterVersion: '0.34.0-alpha.0' })
  try {
    // A clue API call that a stale, compromised or misfiring sub-client
    // forwarded WITH a valid shared session id: the share check passes (the
    // session IS shared), and only the server hook stands between the
    // request and the local plugin's workspace-keyed clue service.
    for (const name of ['clues.list', 'clues.read', 'clues.saveEdit', 'clues.share.import']) {
      const res = await server.pluginPost(`/sidebar/api/${name}`, '', {
        body: JSON.stringify({ sessionId: 'session-a', workspaceId: 'ws-1' }),
      })
      assert.equal(res.status, 403, `${name} is refused on the server half`)
      assert.equal((await res.json()).error.code, 'remote-clues-unsupported')
    }
    assert.equal(loopbackHits.length, 0, 'no clue call reached the local plugin')

    // The four share routes, session located in the query the way their
    // never-present locator reads it — same refusal, same side of the wall.
    for (const sharePath of ['/sidebar/clues/share/export-preview', '/sidebar/clues/share/export', '/sidebar/clues/share/import-preview', '/sidebar/clues/share/import']) {
      const res = await server.pluginPost(sharePath, 'sessionId=session-a', {
        body: JSON.stringify({ workspaceId: 'ws-1' }),
      })
      assert.equal(res.status, 403, `${sharePath} is refused on the server half`)
      assert.equal((await res.json()).error.code, 'remote-clues-unsupported')
    }
    assert.equal(loopbackHits.length, 0, 'no share route reached the local plugin')

    // The refusal is clue-shaped, not request-shaped: an ordinary bridged
    // call on the same adapter still flows to the loopback untouched.
    const tree = await server.pluginPost('/sidebar/api/fs.tree', '', {
      body: JSON.stringify({ sessionId: 'session-a', path: 'src' }),
    })
    assert.equal(tree.status, 200)
    assert.equal(loopbackHits.length, 1, 'fs.tree still reaches the loopback')
  } finally {
    await server.stop()
  }
})

test('PB-12: the upload route rides the shared relay budget; the api route admits the 0.30.0 image-prompt ceiling', async () => {
  // The upload cap no longer hand-copies the relay budget — the adapter
  // imports MAX_UPLOAD_BYTES from lib/upload-limits.js like everyone else,
  // so a "the two numbers move together" pair-pin would be a tautology and
  // is gone with the copy. What stays worth pinning: the route really
  // declares that constant, and the api route's cap is better-sidebar's own
  // 1 MiB (lib/index.js:863), not the relay's.
  const { MAX_UPLOAD_BYTES } = await importLib('upload-limits.js')
  const { adapter } = await loadAdapter()
  const upload = adapter.routes.find((route) => route.path === '/sidebar/upload')
  assert.equal(upload.maxBody, MAX_UPLOAD_BYTES)
  const api = adapter.routes.find((route) => route.path === '/sidebar/api')
  assert.equal(api.maxBody, 1024 * 1024 + 4 * Math.ceil((20 * 1024 * 1024) / 3) + 32, 'the api body cap admits 0.30.0\u2019s image-prompt ceiling')
  const image = adapter.routes.find((route) => route.path === '/sidebar/sidechat-image')
  assert.ok(image !== undefined, '/sidebar/sidechat-image is declared (0.30.0)')
  assert.equal(image.match, 'exact')
  assert.deepEqual(image.methods, ['GET'])
  assert.deepEqual(image.locator, { in: 'query', name: 'childId' })
})

// ---- PB-13: the two WebSockets and the sidechat loop ---------------------------

test('PB-13/PB-26b: the WS routes are in the declaration table as upgrades; the sidechat frame gate reads its locator off the registry', async () => {
  const { adapter } = await loadAdapter()
  for (const path of ['/sidebar/ws/agent-opens', '/sidebar/ws/fs-watch']) {
    const route = adapter.routes.find((entry) => entry.path === path)
    assert.ok(route !== undefined, `${path} is declared`)
    assert.equal(route.upgrade, true, `${path} is an upgrade route`)
    assert.equal(route.match, 'exact')
    assert.deepEqual(route.methods, ['GET'])
    assert.equal(route.locator.in, 'query')
    assert.equal(route.locator.name, 'sessionId')
    // The registry entry carries it too — that is what the tunnel's
    // validation chain (and the handshake table) reads.
    const declared = adapter.declaration.routes.find((entry) => entry.path === path)
    assert.ok(declared !== undefined, `${path} reached the registry`)
    assert.equal(declared.upgrade, true)
    // The 2.1 query convention keeps its exact old declaration shape: NO
    // locator key at all (the digest-compatible form).
    assert.equal('locator' in declared, false, `${path}'s declaration stays locator-free`)
  }

  // PB-26b: the sidechat push feed — the upgrade URL carries NO query, the
  // ids ride the post-handshake JSON frames, so the declaration KEEPS the
  // json-body locator: the tunnel's validation and the client's frame gate
  // read where the ids actually arrive.
  const sidechat = adapter.routes.find((entry) => entry.path === '/sidebar/ws/sidechat')
  assert.ok(sidechat !== undefined, '/sidebar/ws/sidechat is declared')
  assert.equal(sidechat.upgrade, true)
  assert.equal(sidechat.match, 'exact')
  assert.deepEqual(sidechat.methods, ['GET'])
  assert.deepEqual(sidechat.locator, { in: 'json-body', fields: ['threadIds'] })
  const declaredSidechat = adapter.declaration.routes.find((entry) => entry.path === '/sidebar/ws/sidechat')
  assert.ok(declaredSidechat !== undefined, '/sidebar/ws/sidechat reached the registry')
  assert.equal(declaredSidechat.upgrade, true)
  assert.deepEqual(declaredSidechat.locator, { in: 'json-body', fields: ['threadIds'] })
})

test('PB-13 sidechat loop: start forwards and virtualizes the childId; prompt takes the virtual id back to the REAL one; the server admits it through the ancestor chain', async () => {
  // ---- the CLIENT half: start's answer childId comes back VIRTUAL, and a
  // prompt carrying that virtual id forwards as the REAL child id.
  const host = await startFakeHost()
  const relay = fakeRelayClient()
  const { adapter } = await loadAdapter()
  const handle = await installedIntercept(host, relay, adapter)
  // The REAL wire shape: writeOk wraps every /sidebar/api success in
  // {ok:true, value} — the 2026-10-13 regression this test pins.
  relay.answer('/sidebar/api/sidechat.start', {
    status: 200, headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ok: true, value: { childId: 'session-child-1' } }),
  })
  try {
    const start = await host.get('/sidebar/api/sidechat.start', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: virtual('session-a'), question: 'what changed?' }),
    })
    assert.deepEqual(await start.json(), { ok: true, value: { childId: virtual('session-child-1') } }, 'the REAL child id came back VIRTUAL inside the envelope')

    await host.get('/sidebar/api/sidechat.prompt', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ childId: virtual('session-child-1'), text: 'the diff please' }),
    })
    assert.equal(relay.forwarded.length, 2)
    assert.equal(JSON.parse(relay.forwarded[1].body).childId, 'session-child-1', 'the prompt forwarded with the REAL child id')
  } finally {
    handle.uninstall()
    await host.stop()
  }

  // ---- the SERVER half: the SAME virtual-id-shaped flow arrives with the
  // real child id, and the ancestor chain admits it (session-child-1's
  // parent is the shared session-a). An unshared orphan refuses.
  const loopbackHits = []
  const server = await startServerSide({
    loopbackHits,
    parentOf: (sessionId) => (sessionId === 'session-child-1' ? 'session-a' : undefined),
  })
  try {
    const prompt = await server.pluginPost('/sidebar/api/sidechat.prompt', '', {
      body: JSON.stringify({ childId: 'session-child-1', text: 'the diff please' }),
    })
    assert.equal(prompt.status, 200, 'the inherited child is admitted')
    assert.equal(loopbackHits.length, 1)
    assert.equal(JSON.parse(loopbackHits[0].body).childId, 'session-child-1')

    const stranger = await server.pluginPost('/sidebar/api/sidechat.prompt', '', {
      body: JSON.stringify({ childId: 'session-stranger', text: 'hello?' }),
    })
    assert.equal(stranger.status, 403)
    assert.equal((await stranger.json()).error.code, 'not-shared')
    assert.equal(loopbackHits.length, 1, 'the stranger never reached the loopback')
  } finally {
    await server.stop()
  }
})

// ---- PB-26b: the sidechat WebSocket (json-body upgrade) ------------------------

test('PB-26b core: the sidechat watch frame locates, classifies and rewrites its threadIds as a batch', async () => {
  const core = await importLib('plugin-adapter-core.js')
  const { adapter } = await loadAdapter()
  const route = adapter.routes.find((entry) => entry.path === '/sidebar/ws/sidechat')
  assert.ok(route !== undefined)
  const noQuery = new URLSearchParams()
  const pathname = '/sidebar/ws/sidechat'

  // A watch frame with TWO virtual ids: both locate under the same field.
  const watch = { op: 'watch', threadIds: ['zr~a1b2c3d4~session-1', 'zr~a1b2c3d4~session-2'] }
  assert.deepEqual(core.locateAdapterIds(route, pathname, noQuery, watch), [
    { kind: 'json-body', key: 'threadIds', value: 'zr~a1b2c3d4~session-1' },
    { kind: 'json-body', key: 'threadIds', value: 'zr~a1b2c3d4~session-2' },
  ])
  const verdict = core.classifyAdapterRequest(route, pathname, noQuery, watch)
  assert.equal(verdict.kind, 'remote', 'every id virtual → remote')
  const rewrite = core.rewriteAdapterRequest(route, pathname, noQuery, watch, verdict.hits, (virtualId) => core.fromVirtual(virtualId).id)
  assert.equal(rewrite.bodyText, JSON.stringify({ op: 'watch', threadIds: ['session-1', 'session-2'] }), 'the op field rides along, both ids REAL, order intact')

  // A MIXED batch is malformed for the bridge — refuse, never guess.
  const mixed = { op: 'watch', threadIds: [virtual('session-1'), 'session-local'] }
  assert.equal(core.classifyAdapterRequest(route, pathname, noQuery, mixed).kind, 'mixed')

  // A LOCAL-only watch (no virtual id) classifies local — the frame pipe
  // into the plugin's own handler.
  const localWatch = { op: 'watch', threadIds: ['session-local'] }
  assert.equal(core.classifyAdapterRequest(route, pathname, noQuery, localWatch).kind, 'local')

  // The unsubscribe-all (empty list) locates NOTHING — admitted verbatim.
  assert.deepEqual(core.locateAdapterIds(route, pathname, noQuery, { op: 'watch', threadIds: [] }), [])
  assert.equal(core.classifyAdapterRequest(route, pathname, noQuery, { op: 'watch', threadIds: [] }).kind, 'local')

  // A single-id scalar field still locates exactly as before (the string
  // shape the HTTP routes use).
  assert.deepEqual(core.locateAdapterIds(route, pathname, noQuery, { threadIds: virtual('s-1') }), [
    { kind: 'json-body', key: 'threadIds', value: virtual('s-1') },
  ])
})

test('PB-26b client: a LOCAL watch thread pipes into the plugin\u2019s own sidechat handler; a REMOTE one opens the tunnel with the ids rewritten REAL', async () => {
  const host = await startFakeHost()
  const relay = fakeRelayClient()
  const { adapter } = await loadAdapter()
  const handle = await installedIntercept(host, relay, adapter)
  try {
    // ---- LOCAL: the watch ids are plain local ids — the frame half wires
    // the exchange into the plugin's own upgrade handler (its 101 head is
    // stripped; the browser sees exactly one) and the echo comes back.
    const localWs = new WebSocket(`ws://127.0.0.1:${host.port}/sidebar/ws/sidechat`)
    const localOpened = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve('timeout'), 3000)
      localWs.addEventListener('open', () => { clearTimeout(timer); resolve(true) })
      localWs.addEventListener('error', () => { clearTimeout(timer); resolve(false) })
    })
    assert.equal(localOpened, true, 'the local handshake opened')
    const localMessages = []
    localWs.addEventListener('message', (event) => { localMessages.push(String(event.data)) })
    localWs.send(JSON.stringify({ op: 'watch', threadIds: ['session-local'] }))
    await waitFor(() => host.hits.localSidechat === 1 && localMessages.length === 1, 1000)
    assert.equal(host.hits.localSidechat, 1, 'the plugin\u2019s OWN sidechat handler served the local watch')
    assert.deepEqual(localMessages, [JSON.stringify({ local: true, watched: ['session-local'] })], 'the echo crossed the in-memory pipe')
    assert.equal(relay.tunnelOpens.length, 0, 'no tunnel for a local thread')

    // ---- REMOTE: the watch ids are virtual — the frame half opens the
    // byte tunnel and re-frames the watch with the ids REAL (masked, client
    // style — exactly what the server's send gate parses and re-checks).
    const remoteWs = new WebSocket(`ws://127.0.0.1:${host.port}/sidebar/ws/sidechat`)
    const remoteOpened = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve('timeout'), 3000)
      remoteWs.addEventListener('open', () => { clearTimeout(timer); resolve(true) })
      remoteWs.addEventListener('error', () => { clearTimeout(timer); resolve(false) })
    })
    assert.equal(remoteOpened, true, 'the remote handshake opened (the 101 answers immediately)')
    remoteWs.send(JSON.stringify({ op: 'watch', threadIds: [virtual('session-a'), virtual('session-b')] }))
    await waitFor(() => relay.tunnelSends.length === 1, 1000)
    assert.equal(relay.tunnelOpens.length, 1, 'one tunnel opened')
    assert.equal(relay.tunnelOpens[0].path, '/sidebar/ws/sidechat')
    assert.equal(relay.tunnelOpens[0].query, '', 'the upgrade carries no query at all')
    assert.equal(host.hits.localSidechat, 1, 'the remote watch never touched the local handler')
    assert.equal(relay.tunnelSends.length, 1, 'the watch crossed as one ordered chunk')
    assert.equal(relay.tunnelSends[0].seq, 0)
    const frame = wsDecodeClientFrame(relay.tunnelSends[0].bytes)
    assert.ok(frame !== null && frame.opcode === 0x1, 'the chunk is one masked text frame')
    assert.deepEqual(JSON.parse(frame.text), { op: 'watch', threadIds: ['session-a', 'session-b'] }, 'the plugin will see the REAL ids, batch intact')

    // An id-LESS frame on the tunnel-bound connection (the unsubscribe-all)
    // stays ON the tunnel — never a pivot to the local handler.
    remoteWs.send(JSON.stringify({ op: 'watch', threadIds: [] }))
    await waitFor(() => relay.tunnelSends.length === 2, 1000)
    assert.equal(relay.tunnelSends.length, 2, 'the unsubscribe-all rode the tunnel verbatim')
    assert.equal(host.hits.localSidechat, 1, 'the unsubscribe-all never opened the local handler')
    const emptyFrame = wsDecodeClientFrame(relay.tunnelSends[1].bytes)
    assert.ok(emptyFrame !== null && emptyFrame.opcode === 0x1, 'the unsubscribe-all is one text frame')
    assert.deepEqual(JSON.parse(emptyFrame.text), { op: 'watch', threadIds: [] })

    // A REAL local id after the tunnel is up is a cross-frame mix: the
    // exchange dies, and the local handler is never reached.
    remoteWs.send(JSON.stringify({ op: 'watch', threadIds: ['session-local'] }))
    const localAfterRemote = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve('still-open'), 3000)
      remoteWs.addEventListener('close', () => { clearTimeout(timer); resolve('closed') })
      remoteWs.addEventListener('error', () => { clearTimeout(timer); resolve('errored') })
    })
    assert.notEqual(localAfterRemote, 'still-open', 'the cross-frame local id closed the exchange')
    await waitFor(() => handle.diagnostics().tunnelsClosed >= 1, 1000)
    assert.equal(relay.tunnelSends.length, 2, 'the local id never travelled')
    assert.equal(host.hits.localSidechat, 1, 'the local handler was never reached from the tunnel-bound connection')

    localWs.close()
    remoteWs.close()
    await waitFor(() => localWs.readyState >= WebSocket.CLOSING && remoteWs.readyState >= WebSocket.CLOSING, 1000)
  } finally {
    handle.uninstall()
    await host.stop()
  }
})

test('PB-26b-fix: a failed tunnel send tears the exchange down completely — counters, close, socket', async () => {
  const host = await startFakeHost()
  const relay = fakeRelayClient({ failSends: true })
  const { adapter } = await loadAdapter()
  const handle = await installedIntercept(host, relay, adapter)
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${host.port}/sidebar/ws/sidechat`)
    const opened = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve('timeout'), 3000)
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(true) })
      ws.addEventListener('error', () => { clearTimeout(timer); resolve(false) })
    })
    assert.equal(opened, true, 'the handshake opened (the failure is downstream of it)')
    const outcome = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve('still-open'), 3000)
      ws.addEventListener('close', () => { clearTimeout(timer); resolve('closed') })
      ws.addEventListener('error', () => { clearTimeout(timer); resolve('errored') })
      ws.send(JSON.stringify({ op: 'watch', threadIds: [virtual('session-a')] }))
    })
    assert.notEqual(outcome, 'still-open', 'the failed send closed the browser socket')
    await waitFor(() => handle.diagnostics().tunnelsClosed === 1, 1000)
    const diag = handle.diagnostics()
    assert.equal(diag.tunnelsOpened, 1, 'the tunnel opened before the send died')
    assert.equal(diag.tunnelsCurrent, 0, 'no tunnel counter leaked')
    assert.equal(diag.tunnelsClosed, 1, 'the teardown counted exactly once')
    ws.close()
  } finally {
    handle.uninstall()
    await host.stop()
  }
})

// ---- 0.34.0-alpha.0: selection.translate forwards, the clue surface refuses ------------

test('0.34.0-alpha.0: selection.translate is a session-scoped write in the table; the 48 clue methods are all registered (never forwarded)', async () => {
  const adapterMod = await importLib('adapters/dsh-better-sidebar/methods.js')
  assert.deepEqual({ ...adapterMod.SIDEBAR_METHODS['selection.translate'] }, { kind: 'write', sessionField: 'sessionId' })
  // Every clues.* table entry carries NO sessionField — the wire payloads
  // are workspace-keyed; a sessionField here would be a lie the locator
  // could act on.
  const clueEntries = Object.entries(adapterMod.SIDEBAR_METHODS).filter(([name]) => name.startsWith('clues.'))
  assert.equal(clueEntries.length, 48, 'the whole 0.34 clue family is registered')
  for (const [name, spec] of clueEntries) {
    assert.equal(spec.sessionField, undefined, `${name} carries no session field`)
    assert.equal(spec.rewrite, undefined, `${name} has no response rewrite`)
  }
})

test('0.34.0-alpha.0: selection.translate forwards with its real id; every clue shape refuses — remote-context deny, forward-wall, share routes — while locals pass through', async () => {
  const host = await startFakeHost()
  const relay = fakeRelayClient()
  // The 0.34 generation: the gated share routes exist only here (PB-27).
  const { adapter } = await loadAdapter('0.34.0-alpha.0')
  const handle = await installedIntercept(host, relay, adapter, { currentSession: virtual('session-a') })
  try {
    // selection.translate: session-scoped like git.suggest-message — forwards.
    const translate = await host.get('/sidebar/api/selection.translate', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: virtual('session-a'), text: 'hello', language: 'zh' }),
    })
    assert.equal(translate.status, 200)
    assert.equal(relay.forwarded.length, 1)
    assert.equal(JSON.parse(relay.forwarded[0].body).sessionId, 'session-a', 'the id arrived REAL')
    assert.equal(relay.forwarded[0].path, '/sidebar/api/selection.translate')

    // A workspace-keyed clue call from a REMOTE panel: no session field in
    // the payload, the deny hook answers before locating — the local plugin
    // NEVER sees it (it would answer with the local machine's library).
    const clueList = await host.get('/sidebar/api/clues.list', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'ws-1' }),
    })
    assert.equal(clueList.status, 503)
    assert.equal((await clueList.json()).error.reason, 'remote-clues-unsupported')
    assert.equal(host.hits.local, 0, 'the clue call never fell to the local plugin')

    // The workspaceForSession probe carries a REAL session field in the
    // payload — the deny hook still fires first, same refusal.
    const probe = await host.get('/sidebar/api/clues.workspaceForSession', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: virtual('session-a') }),
    })
    assert.equal(probe.status, 503)
    assert.equal((await probe.json()).error.reason, 'remote-clues-unsupported')
    assert.equal(host.hits.local, 0)
    assert.equal(relay.forwarded.length, 1, 'no clue call ever left for the relay')

    // The four share routes refuse the same way in a remote context.
    for (const path of ['/sidebar/clues/share/export-preview', '/sidebar/clues/share/export', '/sidebar/clues/share/import-preview', '/sidebar/clues/share/import']) {
      const share = await host.get(path, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId: 'ws-1' }),
      })
      assert.equal(share.status, 503, `${path} refuses in a remote context`)
      assert.equal((await share.json()).error.reason, 'remote-clues-unsupported')
    }
    assert.equal(host.hits.local, 0, 'no share route fell to the local plugin')
    handle.uninstall()

    // A LOCAL panel keeps every clue shape exactly as without zen-remote:
    // nothing located → passthrough to the local plugin, hook silent.
    const localHandle = await installedIntercept(host, relay, adapter, { currentSession: 'session-local' })
    const localList = await host.get('/sidebar/api/clues.list', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'ws-1' }),
    })
    assert.deepEqual(await localList.json(), { ok: true, value: { local: true } })
    assert.equal(host.hits.local, 1, 'the local clue call reached the local plugin')
    const localShare = await host.get('/sidebar/clues/share/export', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'ws-1' }),
    })
    // The fake host has no share handler — a 404 proves the interceptor
    // passed it through instead of refusing (its own answer would be 503).
    assert.equal(localShare.status, 404, 'the local share POST passed through the intercept')
    assert.equal(relay.forwarded.length, 1, 'nothing local ever left for the relay')
    localHandle.uninstall()
  } finally {
    handle.uninstall()
    await host.stop()
  }
})

test('0.34.0-alpha.0: a clue call that somehow classifies remote dies on the forward wall (client-half request hook)', async () => {
  // The route deny hook keys on the BROWSER's current session. A clue call
  // that slips past it with a virtual session field (a future UI attaching
  // sessionId, a stale cache replayed in a mixed context) must still not
  // cross the relay: the client-half request hook refuses every clues.*
  // forward unconditionally.
  const adapterMod = await importLib('adapters/dsh-better-sidebar/index.js')
  const hook = adapterMod.dshBetterSidebarAdapter.client.request
  for (const name of ['clues.list', 'clues.workspaceForSession', 'clues.share.import', 'clues.saveEdit']) {
    const verdict = hook({
      method: 'POST',
      pathname: `/sidebar/api/${name}`,
      route: adapterMod.dshBetterSidebarAdapter.routes[0],
      query: new URLSearchParams(),
      body: { sessionId: 'session-a' },
    })
    assert.deepEqual(verdict, { allow: false, reason: 'remote-clues-unsupported' }, `${name} never crosses the relay`)
  }
  // Symmetric with server.request: bare /sidebar/api/clues and all four
  // /sidebar/clues/share/* routes also refuse unconditionally in client.request.
  assert.deepEqual(
    hook({
      method: 'POST',
      pathname: '/sidebar/api/clues',
      route: adapterMod.dshBetterSidebarAdapter.routes[0],
      query: new URLSearchParams(),
      body: { sessionId: 'session-a' },
    }),
    { allow: false, reason: 'remote-clues-unsupported' },
    '/sidebar/api/clues never crosses the relay',
  )
  for (const sharePath of ['/sidebar/clues/share/export-preview', '/sidebar/clues/share/export', '/sidebar/clues/share/import-preview', '/sidebar/clues/share/import']) {
    const shareRoute = adapterMod.dshBetterSidebarAdapter.routes.find((entry) => entry.path === sharePath)
    const verdict = hook({
      method: 'POST',
      pathname: sharePath,
      route: shareRoute,
      query: new URLSearchParams({ sessionId: 'session-a' }),
      body: undefined,
    })
    assert.deepEqual(verdict, { allow: false, reason: 'remote-clues-unsupported' }, `${sharePath} never crosses the relay`)
  }
  // selection.translate passes the wall — with its widened header budget
  // verdict (PB-27 finding 3, the 90 s upstream budget) — git.suggest-message
  // carries its 60 s header budget, and regular pre-0.34 methods forward with
  // the plain verdict.
  for (const name of ['fs.tree', 'git.status']) {
    const verdict = hook({
      method: 'POST',
      pathname: `/sidebar/api/${name}`,
      route: adapterMod.dshBetterSidebarAdapter.routes[0],
      query: new URLSearchParams(),
      body: { sessionId: 'session-a' },
    })
    assert.deepEqual(verdict, { allow: true }, `${name} still forwards`)
  }
  const suggest = hook({
    method: 'POST',
    pathname: '/sidebar/api/git.suggest-message',
    route: adapterMod.dshBetterSidebarAdapter.routes[0],
    query: new URLSearchParams(),
    body: { sessionId: 'session-a' },
  })
  assert.deepEqual(suggest, { allow: true, headerTimeoutMs: 60_000 }, 'git.suggest-message forwards with the widened header budget')
  const translate = hook({
    method: 'POST',
    pathname: '/sidebar/api/selection.translate',
    route: adapterMod.dshBetterSidebarAdapter.routes[0],
    query: new URLSearchParams(),
    body: { sessionId: 'session-a', text: 'hello', language: 'zh' },
  })
  assert.deepEqual(translate, { allow: true, headerTimeoutMs: 120_000 }, 'selection.translate forwards with the widened header budget')
})

test('BS34-2: client.request blocks /sidebar/clues/share/export with panelHint=local and virtual sessionId before crossing relay', async () => {
  const host = await startFakeHost()
  const relay = fakeRelayClient()
  const { adapter } = await loadAdapter('0.34.0-alpha.0')
  const handle = await installedIntercept(host, relay, adapter, { currentSession: virtual('session-a') })
  try {
    const res = await host.get(`/sidebar/clues/share/export?sessionId=${encodeURIComponent(virtual('session-a'))}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-zen-remote-panel-session': 'local' },
      body: JSON.stringify({ workspaceId: 'ws-1' }),
    })
    assert.equal(res.status, 503)
    assert.equal((await res.json()).error.reason, 'remote-clues-unsupported')
    assert.equal(relay.forwarded.length, 0, 'the share route never crossed the relay')
    assert.equal(host.hits.local, 0, 'the local plugin never ran')
  } finally {
    handle.uninstall()
    await host.stop()
  }
})

test('0.34.0-alpha.0: the surface digest is whitelisted; the extractor widened namespaces re-hash older generations byte-identically', async () => {
  const mod = await importLib('adapters/dsh-better-sidebar/surface.js')
  const core = await importLib('plugin-adapter-core.js')
  const adaptersMod = await importLib('adapters/index.js')
  const raw = adaptersMod.ADAPTERS.find((entry) => entry.plugin === 'dsh-better-sidebar')
  assert.equal(typeof raw.surfaces['4988812a1d408484'], 'string', 'the 0.34.0-alpha.0 generation is whitelisted')
  // The widened extraction (clues/selection namespaces, multi-dot keys) is
  // additive-only: a synthetic pre-0.34 shape hashes exactly as before.
  const pre34 = `const api = {\n  "fs.tree": async () => {},\n  "git.graph": async () => {},\n}\nregister("/sidebar/api");\n`
  const withClues = `${pre34}  "clues.list": async () => {},\n  "clues.pins.list": async () => {},\n`
  const a = mod.extractBetterSidebarSurface(pre34)
  const b = mod.extractBetterSidebarSurface(withClues)
  assert.notEqual(mod.betterSidebarSurfaceDigest(a), mod.betterSidebarSurfaceDigest(b), 'clues keys change the digest')
  assert.ok(b.methods.includes('clues.pins.list'), 'multi-dot names extract')
  // An unlisted 0.34.x alpha with the same wire surface registers.
  const normalized = core.normalizeAdapter(raw, '0.34.0-alpha.9', { surfaceDigest: '4988812a1d408484' })
  assert.equal(normalized.declaration.version, '0.34.0-alpha.9')

  // Every pre-0.34 listed version keeps its exact pre-gate route table and
  // byte-identical digest (excluding the requiresSurface-gated 0.34 routes).
  const pre34Only = { ...raw, routes: raw.routes.filter((route) => route.requiresSurface === undefined) }
  for (const version of raw.versions) {
    if (version === '0.34.0-alpha.0' || version === '0.34.0-alpha.4' || version === '0.34.0' || version === '0.34.1' || version === '0.35.0' || version === '0.35.1' || version === '0.36.0' || version === '0.37.0') continue
    const gated = core.normalizeAdapter(raw, version, { surfaceDigest: SURFACE_DIGEST_BY_VERSION[version] })
    const baseline = core.normalizeAdapter(pre34Only, version)
    assert.equal(gated.digest, baseline.digest, `${version} keeps pre-0.34 digest byte-identical`)
    assert.equal(gated.routes.length, baseline.routes.length, `${version} drops gated 0.34 share routes`)
  }
})

test('PB-27 r3: the browser annotate overrides a STALE remote report — a local clue read passes on the first try after switching back', async () => {
  // The r2 verdict's finding: the user switches back to a LOCAL session,
  // the first uncached clue load fires at once — but the backend's current-
  // session report is still the PREVIOUS window's remote value (up to 1 s
  // behind, shared process-wide). The deny hook must judge THIS request by
  // the browser wrapper's per-request annotation
  // (x-zen-remote-panel-session: local), not by the stale report: the call
  // passes to the local plugin on the first try — no 503, no retry wait.
  const host = await startFakeHost()
  const relay = fakeRelayClient()
  const { adapter } = await loadAdapter('0.34.0-alpha.0')
  // The STALE value: the intercept still reports a remote session.
  const handle = await installedIntercept(host, relay, adapter, { currentSession: virtual('session-a') })
  try {
    // Before the fix: no annotation, the stale report refuses (the
    // r2 reproduction — first try 503s, loopback zero hits).
    const without = await host.get('/sidebar/api/clues.list', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'ws-1' }),
    })
    assert.equal(without.status, 503, 'unannotated: the stale report still refuses (unchanged belt-and-braces)')
    assert.equal((await without.json()).error.reason, 'remote-clues-unsupported')
    assert.equal(host.hits.local, 0)

    // The annotated call — the exact shape the browser wrapper sends once
    // the page is local — passes to the LOCAL plugin on the first try.
    const withHint = await host.get('/sidebar/api/clues.list', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-zen-remote-panel-session': 'local' },
      body: JSON.stringify({ workspaceId: 'ws-1' }),
    })
    assert.equal(withHint.status, 200, 'the annotated local call passes despite the stale remote report')
    assert.deepEqual(await withHint.json(), { ok: true, value: { local: true } })
    assert.equal(host.hits.local, 1, 'the local plugin was hit')
    assert.equal(relay.forwarded.length, 0, 'nothing crossed the relay')
    // …and the annotation never reaches the local plugin itself.
    assert.equal(host.hits.localHeaders[0].panelSession, undefined, 'the annotation header is stripped before the plugin')

    // The four share routes judge the same way (same hook shape).
    const share = await host.get('/sidebar/clues/share/export?sessionId=&workspaceId=ws-1', {
      method: 'POST', headers: { 'x-zen-remote-panel-session': 'local' }, body: '{}',
    })
    assert.notEqual(share.status, 503, 'an annotated share call is not refused by the stale report either')

    // REGRESSION: the wall itself stands — an UNANNOTATED remote clue call
    // (the remote panel shape, blocked in the browser anyway) still refuses.
    const remote = await host.get('/sidebar/api/clues.list', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'ws-1' }),
    })
    assert.equal(remote.status, 503)
    assert.equal((await remote.json()).error.reason, 'remote-clues-unsupported')

    // The hint is narrow: it must not smuggle a REAL virtual session's
    // located ids — a call that carries virtual session ids still classifies
    // remote and refuses at the forward wall (annotation or not).
    const virtualClue = await host.get('/sidebar/api/clues.list', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-zen-remote-panel-session': 'local' },
      body: JSON.stringify({ workspaceId: 'ws-1', sessionId: virtual('session-a') }),
    })
    assert.equal(virtualClue.status, 503, 'a virtual session id in the payload still refuses')
    assert.equal(relay.forwarded.length, 0)

    // Other deny-hook consumers do not inherit the hint unless annotated:
    // open.external unannotated still refuses under the stale report.
    const openUnannotated = await host.get('/sidebar/api/open.external', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'reveal', path: '/etc' }),
    })
    assert.equal(openUnannotated.status, 503, 'open.external keeps refusing from the stale report when unannotated')

    handle.uninstall()
  } finally {
    handle.uninstall()
    await host.stop()
  }
})

test('PB-27 r4: the panel hint is scoped to the clue surface alone — an annotated NON-clue request still judges by the report', async () => {
  // The r3 regression (three-review finding): the r3 override blanked the
  // report for EVERY deny hook, so a remote session's annotated
  // open.external — a no-session-field call — would pass as "no remote
  // panel" and land on the local plugin, opening a link on the sub-client's
  // own machine. The hint must speak only for the clue surface's hooks.
  const host = await startFakeHost()
  const relay = fakeRelayClient()
  const { adapter } = await loadAdapter('0.34.0-alpha.0')
  const handle = await installedIntercept(host, relay, adapter, { currentSession: virtual('session-a') })
  try {
    // 复验一 (the core regression): annotated open.external under a remote
    // report must STILL refuse — the hint means nothing outside clues.
    const annotatedOpen = await host.get('/sidebar/api/open.external', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-zen-remote-panel-session': 'local' },
      body: JSON.stringify({ action: 'reveal', path: '/etc' }),
    })
    assert.equal(annotatedOpen.status, 503, 'annotated non-clue calls do NOT pass — the hint is scoped')
    assert.equal((await annotatedOpen.json()).error.reason, 'remote-open-unsupported')
    assert.equal(host.hits.local, 0, 'nothing reached the local plugin')
    // Every ordinary no-hint session method keeps its report-driven
    // judgment: fs.tree with a virtual id still forwards.
    const tree = await host.get('/sidebar/api/fs.tree', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-zen-remote-panel-session': 'local' },
      body: JSON.stringify({ sessionId: virtual('session-a'), path: 'src' }),
    })
    assert.equal(tree.status, 200)
    assert.equal(relay.forwarded.length, 1, 'session-scoped forwards are unaffected by the hint')

    // 复验二 regression: the r3 behavior must not degrade — the annotated
    // clue read still passes on the first try under the stale report.
    const clue = await host.get('/sidebar/api/clues.list', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-zen-remote-panel-session': 'local' },
      body: JSON.stringify({ workspaceId: 'ws-1' }),
    })
    assert.equal(clue.status, 200, 'the annotated clue read still passes')
    assert.deepEqual(await clue.json(), { ok: true, value: { local: true } })
    assert.equal(relay.forwarded.length, 1, 'clues still never cross the relay')

    // 复验三: no smuggling — a NON-exact hint value is ignored everywhere,
    // and the unannotated clue call still refuses off the remote report.
    const wrongValue = await host.get('/sidebar/api/clues.list', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-zen-remote-panel-session': 'locale' },
      body: JSON.stringify({ workspaceId: 'ws-1' }),
    })
    assert.equal(wrongValue.status, 503, 'only the exact value local speaks')
    const smuggled = await host.get('/sidebar/api/clues.list', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-zen-remote-panel-session': 'local' },
      body: JSON.stringify({ workspaceId: 'ws-1', sessionId: virtual('session-a') }),
    })
    assert.equal(smuggled.status, 503, 'a virtual id in the payload still refuses')

    handle.uninstall()
  } finally {
    handle.uninstall()
    await host.stop()
  }
})

// ---- 0.34.0-alpha.4: official sidechat digest, clues share gates, forwarding ----

test('0.34.0-alpha.4: digest is whitelisted, gated clues/share routes stay active, and forwarding/denies hold across both halves', async () => {
  const core = await importLib('plugin-adapter-core.js')
  const surfaceMod = await importLib('adapters/dsh-better-sidebar/surface.js')
  const adaptersMod = await importLib('adapters/index.js')
  const raw = adaptersMod.ADAPTERS.find((entry) => entry.plugin === 'dsh-better-sidebar')
  assert.equal(typeof raw.surfaces['3a32d16ca2975659'], 'string', 'the 0.34.0-alpha.4 generation is whitelisted')

  const sharePaths = [
    '/sidebar/clues/share/export-preview',
    '/sidebar/clues/share/export',
    '/sidebar/clues/share/import-preview',
    '/sidebar/clues/share/import',
  ]
  const listed = core.normalizeAdapter(raw, '0.34.0-alpha.4', { surfaceDigest: '3a32d16ca2975659' })
  assert.equal(listed.declaration.version, '0.34.0-alpha.4')
  for (const sharePath of sharePaths) {
    assert.ok(listed.routes.some((route) => route.path === sharePath), `${sharePath} is retained on 0.34.0-alpha.4`)
  }
  const unlisted = core.normalizeAdapter(raw, '0.34.0-alpha.5', { surfaceDigest: '3a32d16ca2975659' })
  assert.equal(unlisted.declaration.version, '0.34.0-alpha.5')
  for (const sharePath of sharePaths) {
    assert.ok(unlisted.routes.some((route) => route.path === sharePath), `${sharePath} is retained for unlisted 0.34.0-alpha.4 wire-identical builds`)
  }

  const auditBundle = '/tmp/bs-alpha4-audit/pkg-side/package/lib/index.js'
  if (fs.existsSync(auditBundle)) {
    const surface = surfaceMod.extractBetterSidebarSurface(fs.readFileSync(auditBundle, 'utf8'))
    assert.equal(surfaceMod.surfaceLooksHealthy(surface), true, 'alpha.4 bundle surface meets health threshold')
    assert.equal(surfaceMod.betterSidebarSurfaceDigest(surface), '3a32d16ca2975659', 'alpha.4 bundle hashes to expected digest')
  }

  // Client half: deny hook + forward wall with panelHint=local + normal forwarding
  const host = await startFakeHost()
  const relay = fakeRelayClient()
  const handle = await installedIntercept(host, relay, listed, { currentSession: virtual('session-a') })
  try {
    const clueDeny = await host.get('/sidebar/api/clues.list', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'ws-1' }),
    })
    assert.equal(clueDeny.status, 503)
    assert.equal((await clueDeny.json()).error.reason, 'remote-clues-unsupported')

    for (const sharePath of sharePaths) {
      const shareDeny = await host.get(sharePath, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId: 'ws-1' }),
      })
      assert.equal(shareDeny.status, 503, `${sharePath} refuses via deny hook`)
      assert.equal((await shareDeny.json()).error.reason, 'remote-clues-unsupported')

      const shareWall = await host.get(`${sharePath}?sessionId=${encodeURIComponent(virtual('session-a'))}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-zen-remote-panel-session': 'local' },
        body: JSON.stringify({ workspaceId: 'ws-1' }),
      })
      assert.equal(shareWall.status, 503, `${sharePath} refuses on client forward wall even with panelHint=local`)
      assert.equal((await shareWall.json()).error.reason, 'remote-clues-unsupported')
    }
    assert.equal(relay.forwarded.length, 0, 'no clue or share route crossed the relay')

    const tree = await host.get('/sidebar/api/fs.tree', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: virtual('session-a'), path: 'src' }),
    })
    assert.equal(tree.status, 200)
    assert.equal(relay.forwarded.length, 1)
    assert.equal(JSON.parse(relay.forwarded[0].body).sessionId, 'session-a')

    const translateHookVerdict = raw.client.request({
      method: 'POST',
      pathname: '/sidebar/api/selection.translate',
      route: raw.routes[0],
      query: new URLSearchParams(),
      body: { sessionId: 'session-a', text: 'hello', language: 'zh' },
    })
    assert.deepEqual(translateHookVerdict, { allow: true, headerTimeoutMs: 120_000 })
  } finally {
    handle.uninstall()
    await host.stop()
  }

  // Server half: clues.* and share routes refuse 403; changes.ops strips wait & cwd; fs.tree forwards
  const loopbackHits = []
  const server = await startServerSide({ loopbackHits, adapterVersion: '0.34.0-alpha.4' })
  try {
    const clueSrv = await server.pluginPost('/sidebar/api/clues.list', '', {
      body: JSON.stringify({ sessionId: 'session-a', workspaceId: 'ws-1' }),
    })
    assert.equal(clueSrv.status, 403)
    assert.equal((await clueSrv.json()).error.code, 'remote-clues-unsupported')

    for (const sharePath of sharePaths) {
      const shareSrv = await server.pluginPost(sharePath, 'sessionId=session-a', {
        body: JSON.stringify({ workspaceId: 'ws-1' }),
      })
      assert.equal(shareSrv.status, 403, `${sharePath} refuses 403 on server half`)
      assert.equal((await shareSrv.json()).error.code, 'remote-clues-unsupported')
    }
    assert.equal(loopbackHits.length, 0)

    const opsSrv = await server.pluginPost('/sidebar/api/changes.ops', '', {
      body: JSON.stringify({ sessionId: 'session-a', afterSeq: 3, wait: true, cwd: '/leaked' }),
    })
    assert.equal(opsSrv.status, 200)
    const opsBody = JSON.parse(loopbackHits[0].body)
    assert.equal(opsBody.wait, undefined)
    assert.equal(opsBody.cwd, undefined)
    assert.equal(opsBody.afterSeq, 3)

    const treeSrv = await server.pluginPost('/sidebar/api/fs.tree', '', {
      body: JSON.stringify({ sessionId: 'session-a', path: 'src' }),
    })
    assert.equal(treeSrv.status, 200)
    assert.equal(loopbackHits.length, 2)
  } finally {
    await server.stop()
  }
})

// ---- 0.34.0-rc generation (0.34.0–0.35.1, DSH >=0.3.0-rc.1): rc-line whitelist, git additions, forwarding ----

test('0.34.0-rc generation: digest is whitelisted across all four rc releases, git.init/git.commit-info forward, clues stay refused', async () => {
  const core = await importLib('plugin-adapter-core.js')
  const adaptersMod = await importLib('adapters/index.js')
  const methodsMod = await importLib('adapters/dsh-better-sidebar/methods.js')
  const raw = adaptersMod.ADAPTERS.find((entry) => entry.plugin === 'dsh-better-sidebar')
  assert.equal(typeof raw.surfaces['7614a30a431915da'], 'string', 'the 0.34.0-rc generation is whitelisted')

  // Every rc-line release normalizes and carries the four gated share routes
  // (the rc wire surface still serves them — verified against the npm builds).
  const sharePaths = [
    '/sidebar/clues/share/export-preview',
    '/sidebar/clues/share/export',
    '/sidebar/clues/share/import-preview',
    '/sidebar/clues/share/import',
  ]
  for (const version of ['0.34.0', '0.34.1', '0.35.0', '0.35.1']) {
    const normalized = core.normalizeAdapter(raw, version, { surfaceDigest: '7614a30a431915da' })
    assert.equal(normalized.declaration.version, version)
    for (const sharePath of sharePaths) {
      assert.ok(normalized.routes.some((route) => route.path === sharePath), `${version}: ${sharePath} is retained`)
    }
    // All four rc releases share the one digest, so their route tables —
  }
  // — and their declaration digests — are byte-identical for the same
  // version string. Two different versions still differ by the version field.
  const a = core.normalizeAdapter(raw, '0.34.1', { surfaceDigest: '7614a30a431915da' })
  const b = core.normalizeAdapter(raw, '0.35.1', { surfaceDigest: '7614a30a431915da' })
  assert.equal(a.routes.length, b.routes.length, 'rc releases produce the same route table shape')
  assert.notEqual(a.digest, b.digest, 'the declaration digest keeps the version in the mix')

  // An UNLISTED future rc release with the same wire surface registers too
  // (the whole point of the surfaces whitelist).
  const future = core.normalizeAdapter(raw, '0.35.9', { surfaceDigest: '7614a30a431915da' })
  assert.equal(future.declaration.version, '0.35.9')

  // The two rc-only methods are tabled with the right dispositions and
  // forward end to end like every other git call.
  assert.deepEqual(methodsMod.SIDEBAR_METHODS['git.init'], { kind: 'write', sessionField: 'sessionId' })
  assert.deepEqual(methodsMod.SIDEBAR_METHODS['git.commit-info'], { kind: 'read', sessionField: 'sessionId' })

  const host = await startFakeHost()
  const relay = fakeRelayClient()
  const handle = await installedIntercept(host, relay, a, { currentSession: virtual('session-a') })
  try {
    for (const method of ['git.init', 'git.commit-info']) {
      const res = await host.get(`/sidebar/api/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: virtual('session-a'), hash: 'abc123' }),
      })
      assert.equal(res.status, 200, `${method} forwards for a remote session`)
    }
    assert.equal(relay.forwarded.length, 2)
    assert.equal(JSON.parse(relay.forwarded[0].body).sessionId, 'session-a')

    // An unknown method still refuses — the table widening must not open the door.
    const unknown = await host.get('/sidebar/api/git.invented-method', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: virtual('session-a') }),
    })
    assert.equal(unknown.status, 503, 'unknown methods still refuse')

    // The clue family stays refused on the rc generation exactly as on alpha.
    const clueDeny = await host.get('/sidebar/api/clues.list', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'ws-1' }),
    })
    assert.equal(clueDeny.status, 503)
    assert.equal((await clueDeny.json()).error.reason, 'remote-clues-unsupported')
  } finally {
    handle.uninstall()
    await host.stop()
  }

  // Server half: the rc generation forwards git.init with the cwd strip intact.
  const loopbackHits = []
  const server = await startServerSide({ loopbackHits, adapterVersion: '0.34.1' })
  try {
    const initSrv = await server.pluginPost('/sidebar/api/git.init', '', {
      body: JSON.stringify({ sessionId: 'session-a', cwd: '/leaked' }),
    })
    assert.equal(initSrv.status, 200, 'git.init forwards on the server half')
    assert.equal(JSON.parse(loopbackHits[0].body).cwd, undefined, 'the client cwd hint is stripped')
    const infoSrv = await server.pluginPost('/sidebar/api/git.commit-info', '', {
      body: JSON.stringify({ sessionId: 'session-a', hash: 'abc123' }),
    })
    assert.equal(infoSrv.status, 200, 'git.commit-info forwards on the server half')
  } finally {
    await server.stop()
  }
})

// ---- 0.36.0 generation: digest whitelist, media namespace, five new methods, per-method header timeouts ----

// 0.36.0: git.publish waits on a 30 s upstream git command (runGit's default
// budget), so the adapter widens its relay header wait to 60 s while the
// other methods keep the plain default.
const GIT_PUBLISH_HEADER_TIMEOUT_MS = 60_000

test('0.36.0 generation: digest is whitelisted, gated share routes stay active, five new methods forward with real business shapes and isolated header timeouts, clues and unknown stay refused', async () => {
  const core = await importLib('plugin-adapter-core.js')
  const surfaceMod = await importLib('adapters/dsh-better-sidebar/surface.js')
  const adaptersMod = await importLib('adapters/index.js')
  const methodsMod = await importLib('adapters/dsh-better-sidebar/methods.js')
  const raw = adaptersMod.ADAPTERS.find((entry) => entry.plugin === 'dsh-better-sidebar')
  assert.equal(typeof raw.surfaces['2a00a0507b8e4e25'], 'string', 'the 0.36.0 generation is whitelisted')

  // Surface extractor recognizes the new `media` namespace without perturbing older surfaces.
  const pre36 = `const api = {\n  "fs.tree": async () => {},\n  "git.init": async () => {},\n}\nregister("/sidebar/api");\n`
  const withMedia = `${pre36}  "media.list": async () => {},\n`
  const pre36Surface = surfaceMod.extractBetterSidebarSurface(pre36)
  const withMediaSurface = surfaceMod.extractBetterSidebarSurface(withMedia)
  assert.equal(pre36Surface.methods.includes('media.list'), false)
  assert.ok(withMediaSurface.methods.includes('media.list'), 'media.list is extracted')
  assert.notEqual(
    surfaceMod.betterSidebarSurfaceDigest(pre36Surface),
    surfaceMod.betterSidebarSurfaceDigest(withMediaSurface),
    'adding media.list changes the surface digest',
  )

  // Listed 0.36.0 and an unlisted wire-identical 0.36.x normalize and retain the four gated share routes.
  const sharePaths = [
    '/sidebar/clues/share/export-preview',
    '/sidebar/clues/share/export',
    '/sidebar/clues/share/import-preview',
    '/sidebar/clues/share/import',
  ]
  const normalized = core.normalizeAdapter(raw, '0.36.0', { surfaceDigest: '2a00a0507b8e4e25' })
  assert.equal(normalized.declaration.version, '0.36.0')
  for (const sharePath of sharePaths) {
    assert.ok(normalized.routes.some((route) => route.path === sharePath), `0.36.0: ${sharePath} is retained`)
  }
  const normalized037 = core.normalizeAdapter(raw, '0.37.0', { surfaceDigest: '2a00a0507b8e4e25' })
  assert.equal(normalized037.declaration.version, '0.37.0')
  for (const sharePath of sharePaths) {
    assert.ok(normalized037.routes.some((route) => route.path === sharePath), `0.37.0: ${sharePath} is retained`)
  }
  const unlisted = core.normalizeAdapter(raw, '0.36.1', { surfaceDigest: '2a00a0507b8e4e25' })
  assert.equal(unlisted.declaration.version, '0.36.1')
  for (const sharePath of sharePaths) {
    assert.ok(unlisted.routes.some((route) => route.path === sharePath), `0.36.1: ${sharePath} is retained`)
  }

  // The five 0.36.0 methods are registered with the expected read/write kinds and sessionId scope.
  assert.deepEqual(methodsMod.SIDEBAR_METHODS['media.list'], { kind: 'read', sessionField: 'sessionId' })
  assert.deepEqual(methodsMod.SIDEBAR_METHODS['fs.realpath'], { kind: 'read', sessionField: 'sessionId' })
  assert.deepEqual(methodsMod.SIDEBAR_METHODS['git.repositories'], { kind: 'read', sessionField: 'sessionId' })
  assert.deepEqual(methodsMod.SIDEBAR_METHODS['git.publish'], { kind: 'write', sessionField: 'sessionId' })
  assert.deepEqual(methodsMod.SIDEBAR_METHODS['selection.rewrite'], { kind: 'write', sessionField: 'sessionId' })

  // Real 0.36.0 business shapes: each request carries the fields the upstream
  // client sends (scopePayload / gitPayload / the rewrite payload), and each
  // answer uses the handler's real `{ ok, value }` envelope so pass-through is
  // asserted, not just the session id.
  const cases = [
    {
      method: 'media.list',
      body: (sessionId, withCwd = true) => ({
        sessionId,
        ...(withCwd ? { cwd: '/client/leak' } : {}),
      }),
      answer: {
        ok: true,
        value: {
          rows: [{
            id: 'att-1', kind: 'image', mediaType: 'image/png',
            name: 'shot.png', path: 'shots/shot.png', turn: 2,
          }],
        },
      },
      headerTimeoutMs: undefined,
    },
    {
      method: 'fs.realpath',
      body: (sessionId, withCwd = true) => ({
        sessionId,
        ...(withCwd ? { cwd: '/client/leak' } : {}),
        repoRoot: '/srv/mono',
        path: 'packages/app/../app/index.ts',
      }),
      answer: { ok: true, value: { path: '/srv/mono/packages/app/index.ts' } },
      headerTimeoutMs: undefined,
    },
    {
      method: 'git.repositories',
      body: (sessionId, withCwd = true) => ({
        sessionId,
        ...(withCwd ? { cwd: '/client/leak' } : {}),
        repoRoot: '/srv/mono',
      }),
      answer: {
        ok: true,
        value: [{
          root: '/srv/mono', name: 'mono', kind: 'repository',
          head: { type: 'branch', name: 'main', hash: 'abc123' },
          upstream: 'origin/main', ahead: 1, behind: 0, hasRemotes: true,
        }],
      },
      headerTimeoutMs: undefined,
    },
    {
      method: 'git.publish',
      body: (sessionId, withCwd = true) => ({
        sessionId,
        ...(withCwd ? { cwd: '/client/leak' } : {}),
        repoRoot: '/srv/mono',
        worktree: '/srv/mono-feature',
      }),
      answer: { ok: true, value: { ok: true } },
      headerTimeoutMs: GIT_PUBLISH_HEADER_TIMEOUT_MS,
    },
    {
      method: 'selection.rewrite',
      body: (sessionId) => ({
        sessionId,
        text: 'selected text',
        instruction: 'make it shorter',
      }),
      answer: {
        ok: true,
        value: { text: 'shorter text', provider: 'deepseek', model: 'deepseek-chat' },
      },
      headerTimeoutMs: 120_000,
    },
  ]

  // Per-method header-wait verdicts are strictly isolated: only
  // selection.rewrite (120 s) and git.publish (60 s) widen the relay wait; the
  // three read methods keep the plain default with no override field.
  for (const entry of cases) {
    const verdict = raw.client.request({
      method: 'POST',
      pathname: `/sidebar/api/${entry.method}`,
      route: raw.routes[0],
      query: new URLSearchParams(),
      body: entry.body('session-a', false),
    })
    assert.deepEqual(
      verdict,
      entry.headerTimeoutMs === undefined
        ? { allow: true }
        : { allow: true, headerTimeoutMs: entry.headerTimeoutMs },
      `${entry.method} carries only its own header-timeout verdict`,
    )
  }

  // Client half: all five new methods forward with real sessionId, their own
  // business fields untouched, their own header budget, and the upstream
  // response shape passed through; unknown and clues.* still refuse.
  const host = await startFakeHost()
  const relay = fakeRelayClient()
  const handle = await installedIntercept(host, relay, normalized, { currentSession: virtual('session-a') })
  try {
    for (const entry of cases) {
      relay.answer(`/sidebar/api/${entry.method}`, {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(entry.answer),
      })
      const res = await host.get(`/sidebar/api/${entry.method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(entry.body(virtual('session-a'))),
      })
      assert.equal(res.status, 200, `${entry.method} forwards for a remote session`)
      assert.deepEqual(await res.json(), entry.answer, `${entry.method} response passes through untouched`)
    }
    assert.equal(relay.forwarded.length, cases.length)
    for (let i = 0; i < cases.length; i += 1) {
      const entry = cases[i]
      assert.equal(relay.forwarded[i].path, `/sidebar/api/${entry.method}`)
      assert.deepEqual(
        JSON.parse(relay.forwarded[i].body),
        entry.body('session-a'),
        `${entry.method} rewrites sessionId and keeps its business fields`,
      )
      assert.equal(
        relay.forwarded[i].headerTimeoutMs,
        entry.headerTimeoutMs,
        entry.headerTimeoutMs === undefined
          ? `${entry.method} keeps the plain relay header budget`
          : `${entry.method} forwards its ${entry.headerTimeoutMs} ms header budget`,
      )
    }

    const unknown = await host.get('/sidebar/api/media.invented-method', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: virtual('session-a') }),
    })
    assert.equal(unknown.status, 503, 'unknown methods still refuse on 0.36.0')
    assert.equal((await unknown.json()).error.reason, 'adapter-method-unknown')

    const clueDeny = await host.get('/sidebar/api/clues.list', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'ws-1' }),
    })
    assert.equal(clueDeny.status, 503, 'clues.* still refuses on 0.36.0')
    assert.equal((await clueDeny.json()).error.reason, 'remote-clues-unsupported')
  } finally {
    handle.uninstall()
    await host.stop()
  }

  // Server half: all five new methods forward with client cwd stripped; clues.* still refuses 403.
  const loopbackHits = []
  const server = await startServerSide({ loopbackHits, adapterVersion: '0.36.0' })
  try {
    for (let i = 0; i < cases.length; i += 1) {
      const entry = cases[i]
      const res = await server.pluginPost(`/sidebar/api/${entry.method}`, '', {
        body: JSON.stringify({ ...entry.body('session-a'), cwd: '/leaked' }),
      })
      assert.equal(res.status, 200, `${entry.method} forwards on the server half`)
      assert.deepEqual(
        JSON.parse(loopbackHits[i].body),
        entry.body('session-a', false),
        `${entry.method} strips the client cwd hint and keeps its business fields`,
      )
    }
    const clueSrv = await server.pluginPost('/sidebar/api/clues.list', '', {
      body: JSON.stringify({ sessionId: 'session-a', workspaceId: 'ws-1' }),
    })
    assert.equal(clueSrv.status, 403, 'clues.* refuses 403 on server half for 0.36.0')
    assert.equal((await clueSrv.json()).error.code, 'remote-clues-unsupported')
  } finally {
    await server.stop()
  }
})

test('0.36.0: git.publish header budget covers the 30s upstream git command — 20s and 29s answers still return 200 under a virtual clock', async (t) => {
  const cleanup = createCleanupStack(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  cleanup.add(() => t.mock.timers.reset())

  const adaptersMod = await importLib('adapters/index.js')
  const relayMod = await importLib('relay-client.js')
  const raw = adaptersMod.ADAPTERS.find((entry) => entry.plugin === 'dsh-better-sidebar')
  const verdict = raw.client.request({
    method: 'POST',
    pathname: '/sidebar/api/git.publish',
    route: raw.routes[0],
    query: new URLSearchParams(),
    body: { sessionId: 'session-a', repoRoot: '/srv/mono', worktree: '/srv/mono-feature' },
  })
  assert.deepEqual(verdict, { allow: true, headerTimeoutMs: GIT_PUBLISH_HEADER_TIMEOUT_MS })

  let upstreamDelayMs = 20_000
  const client = relayMod.createRelayClient({
    getServerUrl: () => 'http://127.0.0.1:1',
    getToken: () => 'tok-git-publish',
    // requestTimeoutMs omitted: the relay's plain 15 s budget is under test.
    infoRefreshMs: 0,
    fetchImpl: async (url, init) => {
      if (new URL(String(url)).pathname.endsWith('/v1/handshake')) {
        return new Response(JSON.stringify({
          ok: true, relayProtocol: 1, serverId: 'abcd1234', serverName: 'srv',
          dshVersion: '0.3.0', fingerprints: { algo: 'sha256' },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          resolve(new Response('{"ok":true,"value":{"ok":true}}', {
            status: 200, headers: { 'content-type': 'application/json' },
          }))
        }, upstreamDelayMs)
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer)
          reject(new DOMException('Aborted', 'AbortError'))
        }, { once: true })
      })
    },
  })
  cleanup.add(() => client.stop())
  await client.connect()
  assert.equal(client.state, 'online')

  const request = {
    plugin: 'dsh-better-sidebar',
    version: '0.36.0',
    digest: 'd',
    path: '/sidebar/api/git.publish',
    query: '',
    method: 'POST',
    headerTimeoutMs: verdict.headerTimeoutMs,
  }
  for (const delay of [20_000, 29_000]) {
    upstreamDelayMs = delay
    const pending = client.pluginRequest(request)
    await Promise.resolve()
    t.mock.timers.tick(delay)
    const response = await pending
    assert.equal(response.status, 200, `${delay / 1000}s upstream git answer arrives inside the widened budget`)
    assert.deepEqual(await response.json(), { ok: true, value: { ok: true } })
  }

  // The same upstream delay without the override still dies on the relay's
  // plain 15 s budget: the success above comes from the adapter's override.
  upstreamDelayMs = 20_000
  const plain = client.pluginRequest({ ...request, headerTimeoutMs: undefined })
  await Promise.resolve()
  t.mock.timers.tick(15_000)
  await assert.rejects(
    () => plain,
    (error) => error instanceof relayMod.RelayError && error.code === 'request-timeout',
  )
  assert.equal(client.state, 'online')
})

const GIT_LONG_HEADER_TIMEOUT_MS = 60_000

test('git.suggest-message, git.push and git.pull forward a 60s header timeout while regular /sidebar/api/* methods keep the default budget', async () => {
  const core = await importLib('plugin-adapter-core.js')
  const adaptersMod = await importLib('adapters/index.js')
  const raw = adaptersMod.ADAPTERS.find((entry) => entry.plugin === 'dsh-better-sidebar')
  const normalized = core.normalizeAdapter(raw, '0.36.0', { surfaceDigest: '2a00a0507b8e4e25' })

  const cases = [
    {
      method: 'git.suggest-message',
      body: (sessionId) => ({ sessionId, repoRoot: '/srv/mono' }),
      answer: { ok: true, value: { message: 'chore: update deps' } },
      headerTimeoutMs: GIT_LONG_HEADER_TIMEOUT_MS,
    },
    {
      method: 'git.push',
      body: (sessionId) => ({ sessionId, repoRoot: '/srv/mono' }),
      answer: { ok: true, value: { ok: true } },
      headerTimeoutMs: GIT_LONG_HEADER_TIMEOUT_MS,
    },
    {
      method: 'git.pull',
      body: (sessionId) => ({ sessionId, repoRoot: '/srv/mono' }),
      answer: { ok: true, value: { ok: true } },
      headerTimeoutMs: GIT_LONG_HEADER_TIMEOUT_MS,
    },
    {
      method: 'git.status',
      body: (sessionId) => ({ sessionId, repoRoot: '/srv/mono' }),
      answer: { ok: true, value: { files: [] } },
      headerTimeoutMs: undefined,
    },
    {
      method: 'fs.tree',
      body: (sessionId) => ({ sessionId }),
      answer: { ok: true, value: { entries: [] } },
      headerTimeoutMs: undefined,
    },
  ]

  for (const entry of cases) {
    const verdict = raw.client.request({
      method: 'POST',
      pathname: `/sidebar/api/${entry.method}`,
      route: raw.routes[0],
      query: new URLSearchParams(),
      body: entry.body('session-a'),
    })
    assert.deepEqual(
      verdict,
      entry.headerTimeoutMs === undefined
        ? { allow: true }
        : { allow: true, headerTimeoutMs: entry.headerTimeoutMs },
      `${entry.method} returns the expected header-timeout verdict`,
    )
  }

  const host = await startFakeHost()
  const relay = fakeRelayClient()
  const handle = await installedIntercept(host, relay, normalized, { currentSession: virtual('session-a') })
  try {
    for (const entry of cases) {
      relay.answer(`/sidebar/api/${entry.method}`, {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(entry.answer),
      })
      const res = await host.get(`/sidebar/api/${entry.method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(entry.body(virtual('session-a'))),
      })
      assert.equal(res.status, 200, `${entry.method} forwards for a remote session`)
      assert.deepEqual(await res.json(), entry.answer)
    }
    assert.equal(relay.forwarded.length, cases.length)
    for (let i = 0; i < cases.length; i += 1) {
      const entry = cases[i]
      assert.equal(relay.forwarded[i].path, `/sidebar/api/${entry.method}`)
      assert.equal(
        relay.forwarded[i].headerTimeoutMs,
        entry.headerTimeoutMs,
        entry.headerTimeoutMs === undefined
          ? `${entry.method} keeps the plain relay header budget`
          : `${entry.method} forwards its ${entry.headerTimeoutMs} ms header budget`,
      )
    }
  } finally {
    handle.uninstall()
    await host.stop()
  }
})

test('git.suggest-message, git.push and git.pull header budgets cover 30s upstream operations — 20s and 29s answers still return 200 under a virtual clock', async (t) => {
  const cleanup = createCleanupStack(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  cleanup.add(() => t.mock.timers.reset())

  const adaptersMod = await importLib('adapters/index.js')
  const relayMod = await importLib('relay-client.js')
  const raw = adaptersMod.ADAPTERS.find((entry) => entry.plugin === 'dsh-better-sidebar')

  let upstreamDelayMs = 20_000
  const client = relayMod.createRelayClient({
    getServerUrl: () => 'http://127.0.0.1:1',
    getToken: () => 'tok-git-long',
    // requestTimeoutMs omitted: the relay's plain 15 s budget is under test.
    infoRefreshMs: 0,
    fetchImpl: async (url, init) => {
      if (new URL(String(url)).pathname.endsWith('/v1/handshake')) {
        return new Response(JSON.stringify({
          ok: true, relayProtocol: 1, serverId: 'abcd1234', serverName: 'srv',
          dshVersion: '0.3.0', fingerprints: { algo: 'sha256' },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          resolve(new Response('{"ok":true,"value":{"ok":true}}', {
            status: 200, headers: { 'content-type': 'application/json' },
          }))
        }, upstreamDelayMs)
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer)
          reject(new DOMException('Aborted', 'AbortError'))
        }, { once: true })
      })
    },
  })
  cleanup.add(() => client.stop())
  await client.connect()
  assert.equal(client.state, 'online')

  for (const method of ['git.suggest-message', 'git.push', 'git.pull']) {
    const verdict = raw.client.request({
      method: 'POST',
      pathname: `/sidebar/api/${method}`,
      route: raw.routes[0],
      query: new URLSearchParams(),
      body: { sessionId: 'session-a', repoRoot: '/srv/mono' },
    })
    assert.deepEqual(verdict, { allow: true, headerTimeoutMs: GIT_LONG_HEADER_TIMEOUT_MS }, `${method} gets 60 s headerTimeoutMs`)

    const request = {
      plugin: 'dsh-better-sidebar',
      version: '0.36.0',
      digest: 'd',
      path: `/sidebar/api/${method}`,
      query: '',
      method: 'POST',
      headerTimeoutMs: verdict.headerTimeoutMs,
    }
    for (const delay of [20_000, 29_000]) {
      upstreamDelayMs = delay
      const pending = client.pluginRequest(request)
      await Promise.resolve()
      t.mock.timers.tick(delay)
      const response = await pending
      assert.equal(response.status, 200, `${method}: ${delay / 1000}s upstream answer arrives inside the widened budget`)
      assert.deepEqual(await response.json(), { ok: true, value: { ok: true } })
    }
  }

  // A regular method without an override still uses the relay's plain 15 s budget.
  const regularVerdict = raw.client.request({
    method: 'POST',
    pathname: '/sidebar/api/git.status',
    route: raw.routes[0],
    query: new URLSearchParams(),
    body: { sessionId: 'session-a', repoRoot: '/srv/mono' },
  })
  assert.deepEqual(regularVerdict, { allow: true })

  upstreamDelayMs = 20_000
  const plain = client.pluginRequest({
    plugin: 'dsh-better-sidebar',
    version: '0.36.0',
    digest: 'd',
    path: '/sidebar/api/git.status',
    query: '',
    method: 'POST',
    headerTimeoutMs: regularVerdict.headerTimeoutMs,
  })
  await Promise.resolve()
  t.mock.timers.tick(15_000)
  await assert.rejects(
    () => plain,
    (error) => error instanceof relayMod.RelayError && error.code === 'request-timeout',
  )
  assert.equal(client.state, 'online')
})

test('verify-better-sidebar-tarballs.mjs stays in sync with dshBetterSidebarAdapter.versions and CLUES_SHARE_SURFACES', async () => {
  const adaptersMod = await importLib('adapters/index.js')
  const core = await importLib('plugin-adapter-core.js')
  const raw = adaptersMod.ADAPTERS.find((entry) => entry.plugin === 'dsh-better-sidebar')
  assert.ok(raw !== undefined, 'dsh-better-sidebar adapter is registered')

  const scriptPath = path.join(__dirname, '..', 'scripts', 'verify-better-sidebar-tarballs.mjs')
  const scriptSource = fs.readFileSync(scriptPath, 'utf8')

  const pluginSourcesMatch = scriptSource.match(/const PLUGIN_SOURCES = \[([\s\S]*?)\]/)
  assert.ok(pluginSourcesMatch !== null, 'PLUGIN_SOURCES array found in scripts/verify-better-sidebar-tarballs.mjs')
  const pluginSourceEntries = [...pluginSourcesMatch[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1])
  const pluginSourceVersions = pluginSourceEntries.map((entry) => {
    const versionMatch = entry.match(/^\/tmp\/bs-versions\/([^/]+)\/lib\/index\.js$/)
    assert.ok(versionMatch !== null, `unexpected PLUGIN_SOURCES entry shape: ${entry}`)
    return versionMatch[1]
  })
  assert.deepEqual(
    pluginSourceVersions,
    raw.versions,
    'PLUGIN_SOURCES in scripts/verify-better-sidebar-tarballs.mjs matches dshBetterSidebarAdapter.versions',
  )

  const shareGenerationsMatch = scriptSource.match(/const SHARE_GENERATIONS = new Set\(\[([\s\S]*?)\]\)/)
  assert.ok(shareGenerationsMatch !== null, 'SHARE_GENERATIONS set found in scripts/verify-better-sidebar-tarballs.mjs')
  const shareGenerations = [...shareGenerationsMatch[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1])

  const shareRoutes = raw.routes.filter((route) => route.path.startsWith('/sidebar/clues/share/'))
  assert.equal(shareRoutes.length, 4, 'adapter declares the four gated /sidebar/clues/share/* routes')
  const shareSurfaces = new Set(shareRoutes[0].requiresSurface ?? [])
  assert.ok(shareSurfaces.size > 0, 'gated share routes declare CLUES_SHARE_SURFACES digests')

  const expectedShareGenerations = raw.versions.filter((version) => {
    const digest = SURFACE_DIGEST_BY_VERSION[version]
    assert.ok(digest !== undefined, `SURFACE_DIGEST_BY_VERSION covers ${version}`)
    const normalized = core.normalizeAdapter(raw, version, { surfaceDigest: digest })
    const normalizedShareRoutes = normalized.routes.filter((route) => route.path.startsWith('/sidebar/clues/share/'))
    if (shareSurfaces.has(digest)) {
      assert.equal(normalizedShareRoutes.length, 4, `${version}: CLUES_SHARE_SURFACES digest activates 4 share routes`)
      return true
    }
    assert.equal(normalizedShareRoutes.length, 0, `${version}: pre-0.34 digest keeps 0 share routes`)
    return false
  })

  assert.deepEqual(
    shareGenerations,
    expectedShareGenerations,
    'SHARE_GENERATIONS in scripts/verify-better-sidebar-tarballs.mjs covers all 0.34+ versions carrying CLUES_SHARE_SURFACES digests',
  )
})
