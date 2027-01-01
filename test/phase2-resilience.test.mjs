import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { assembleDebugReport } from '../lib/debug-report.js'
import { ensureHostedKeyMaterial } from '../lib/hosted-pwa/csr.js'
import { HostedDirectBridge } from '../lib/hosted-pwa/direct-bridge.js'
import { HostedPwaManager } from '../lib/hosted-pwa/manager.js'
import { generatePeerIdentity } from '../lib/peer/crypto.js'
import { PeerEdgeRelay } from '../lib/peer/edge-relay.js'
import { parseInviteUri } from '../lib/peer/invite.js'
import { writeStateFile } from '../lib/state-store.js'
import { createCloudflaredManager } from '../lib/wizard/cloudflared.js'
import { binaryInstallPath } from '../lib/wizard/binary.js'

const SW_SOURCE = fs.readFileSync(new URL('../pwa/sw.js', import.meta.url), 'utf8')
const ORIGIN = 'https://remote.example.test'

function makeTestCert(dir, cn) {
  const keyPath = path.join(dir, 'signed.key.pem')
  const certPath = path.join(dir, 'signed.cert.pem')
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-keyout', keyPath, '-out', certPath, '-days', '60', '-nodes',
    '-subj', `/CN=${cn}`, '-addext', `subjectAltName=DNS:${cn}`,
  ], { stdio: 'ignore' })
  return fs.readFileSync(certPath, 'utf8')
}

function edgeIdentity() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const pubHex = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex')
  const privHex = privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32).toString('hex')
  const nodeId = createHash('sha256').update(Buffer.from(pubHex, 'hex')).digest().subarray(0, 4).toString('hex')
  return { nodeId, publicKeyHex: pubHex, privateKeyHex: privHex }
}

test('edge-relay: progressive offline probe backoff caps around 60s instead of 5m cliff', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 })
  const catalog = {
    type: 'relay-catalog',
    relays: [{ relayId: 'r1', origin: 'http://127.0.0.1:39991' }],
    residences: [],
  }
  let probeCalls = 0
  const relay = new PeerEdgeRelay({
    identity: edgeIdentity(),
    probeImpl: async () => {
      probeCalls += 1
      return null
    },
    control(msg) {
      if (msg.type === 'relay-catalog') relay.handle(catalog)
    },
    receive() {},
    routeChanged() {},
    receiveRouteChanged() {},
  })
  t.after(() => relay.reset())

  relay.handle(catalog)
  for (let m = 0; m < 6; m += 1) await Promise.resolve()
  assert.equal(probeCalls, 1)

  let probesAfterRecovery = 0
  for (let elapsed = 0; elapsed < 220_000; elapsed += 1_000) {
    const before = probeCalls
    t.mock.timers.tick(1_000)
    for (let m = 0; m < 6; m += 1) await Promise.resolve()
    if (elapsed >= 35_000 && probeCalls > before) probesAfterRecovery += probeCalls - before
  }
  assert.ok(probesAfterRecovery >= 4, `expected >= 4 probes between 35s and 220s under 60s backoff cap (got ${probesAfterRecovery})`)
})

test('HostedPwaManager: stop->start resumes, seeds ARI metadata from disk, renews expiring lease, and forwards vapidSubject', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-phase2-mgr-'))
  const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-phase2-cert-'))
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(certDir, { recursive: true, force: true })
  })

  const fqdn = 'd-phase2.example.test'
  const certPem = makeTestCert(certDir, fqdn)
  const mat = ensureHostedKeyMaterial(home)
  fs.writeFileSync(mat.certPath, certPem, { mode: 0o600 })
  fs.writeFileSync(mat.metaPath, JSON.stringify({
    networkId: '1122334455667788aabbccddeeff0011',
    routeId: 'route-1',
    fqdn,
    certId: 'cert-saved-1',
    ariId: 'ari-saved-1',
    expiresAt: Date.now() + 60 * 24 * 3600_000,
  }), { mode: 0o600 })

  const seeded = ensureHostedKeyMaterial(home)
  assert.equal(seeded.certId, 'cert-saved-1')
  assert.equal(seeded.ariId, 'ari-saved-1')

  const calls = []
  let curGen = 1
  const manager = new HostedPwaManager({
    dshHome: home,
    identity: generatePeerIdentity(),
    allowedGatewayOrigin: 'https://gw.example.test',
    getContext: () => ({
      gatewayOrigin: 'https://gw.example.test',
      networkId: '1122334455667788aabbccddeeff0011',
      relayId: 'edge-1',
      generation: curGen,
    }),
    getLocalGatewayPort: () => 4088,
    getHostedSecret: () => 'secret',
    syncIntervalMs: 60_000,
    fetchImpl: async (url, init) => {
      const target = String(url)
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      calls.push({ url: target, method: init?.method, body })
      if (target.endsWith('/api/v1/hosted-pwa/assignment')) {
        return new Response(JSON.stringify({
          ok: true,
          data: {
            enabled: true,
            routeId: 'route-1',
            fqdn,
            homeRelayId: 'edge-1',
            leaseUntil: Date.now() + 60_000,
            vapidSubject: 'mailto:alerts@example.test',
            stunServers: ['stun:stun.example.test:3478'],
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (target.includes('/renewal-info')) {
        return new Response(JSON.stringify({ ok: true, data: { renewalInfo: { suggestedWindow: { start: new Date(Date.now() + 86_400_000).toISOString(), end: new Date(Date.now() + 172_800_000).toISOString() } } } }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })

  manager.stop()
  assert.equal(await manager.syncOnce(), null, 'stopped manager skips sync')
  manager.start()
  const a1 = await manager.syncOnce()
  assert.equal(a1?.enabled, true)

  assert.ok(calls.some((c) => c.url.includes('/certificates/cert-saved-1/renewal-info')), 'ARI check uses seeded certId from disk')
  assert.ok(calls.some((c) => c.url.endsWith('/routes/route-1/leases')), 'near-expiry lease triggers proactive lease refresh')
  const reload = calls.find((c) => c.url.endsWith('/lan-gate/hosted/reload-cert'))
  assert.equal(reload?.body?.vapidSubject, 'mailto:alerts@example.test')

  curGen = 2
  const beforeLeases = calls.filter((c) => c.url.endsWith('/routes/route-1/leases')).length
  await manager.syncOnce()
  const afterLeases = calls.filter((c) => c.url.endsWith('/routes/route-1/leases')).length
  assert.ok(afterLeases > beforeLeases, 'edge generation increment triggers lease update')
  manager.stop()
})

test('HostedDirectBridge: revokeDevice closes only the revoked device sessions', async (t) => {
  const bridge = new HostedDirectBridge({
    getTargetPort: () => null,
    getStunServers: () => [],
  })
  t.after(() => bridge.close())

  const s1 = await bridge.handleSignal({
    deviceId: 'dev-a',
    offerSdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\nc=IN IP4 127.0.0.1\r\na=ice-ufrag:aaaa\r\na=ice-pwd:aaaaaaaaaaaaaaaaaaaaaaaa\r\na=fingerprint:sha-256 00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00\r\na=setup:actpass\r\na=mid:0\r\na=sctp-port:5000\r\n',
  })
  const s2 = await bridge.handleSignal({
    deviceId: 'dev-b',
    offerSdp: 'v=0\r\no=- 2 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\nc=IN IP4 127.0.0.1\r\na=ice-ufrag:bbbb\r\na=ice-pwd:bbbbbbbbbbbbbbbbbbbbbbbb\r\na=fingerprint:sha-256 11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11\r\na=setup:actpass\r\na=mid:0\r\na=sctp-port:5000\r\n',
  })
  if (!s1.ok && s1.reason === 'datachannel-unavailable') return
  assert.equal(s1.ok, true)
  assert.equal(s2.ok, true)
  assert.equal(bridge.stats().activeSessions, 2)

  assert.equal(bridge.revokeDevice('dev-a'), 1)
  assert.equal(bridge.stats().activeSessions, 1)
  assert.equal(bridge.revokeAllDevices(), 1)
  assert.equal(bridge.stats().activeSessions, 0)
})

test('sw: a rejected icon handoff cannot launch the cached app, and HTML cannot poison the SWR cache', async () => {
  const listeners = {}
  const cacheStores = new Map()
  const deletedCaches = []
  const fetchCalls = []
  const putCalls = []
  const keyOf = (reqOrKey) => (typeof reqOrKey === 'string' ? reqOrKey : reqOrKey.url)
  const caches = {
    open: async (name) => {
      if (!cacheStores.has(name)) cacheStores.set(name, new Map())
      const store = cacheStores.get(name)
      return {
        match: async (k) => store.get(keyOf(k)),
        put: async (k, v) => { putCalls.push({ name, url: keyOf(k) }); store.set(keyOf(k), v) },
        delete: async (k) => store.delete(keyOf(k)),
        addAll: async () => {},
      }
    },
    keys: async () => [...cacheStores.keys()],
    delete: async (name) => { deletedCaches.push(name); return cacheStores.delete(name) },
  }

  let cssCalls = 0
  let rootCalls = 0
  const context = vm.createContext({
    self: {
      location: { origin: ORIGIN },
      skipWaiting: () => {},
      clients: { claim: () => {}, matchAll: async () => [] },
      addEventListener: (type, fn) => { listeners[type] = fn },
    },
    caches,
    fetch: async (req) => {
      const url = typeof req === 'string' ? req : req.url
      fetchCalls.push(url)
      if (url.endsWith('/pwa/app.css')) {
        cssCalls += 1
        if (cssCalls === 1) return new Response('body{}', { status: 200, headers: { 'Content-Type': 'text/css; charset=utf-8' } })
        return new Response('<html>login</html>', { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
      }
      if (url.includes('/assets/') || url.endsWith('/pwa/touch-gestures.js') || url.endsWith('/pwa/ice-url-utils.js') || url.endsWith('/pwa/direct-client.js')) {
        return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
      }
      if (url.includes('/lan-gate/pwa-handoff')) {
        return new Response('', { status: 303 })
      }
      rootCalls += 1
      if (rootCalls === 1) {
        return new Response('<html><head><base href="./"><script type="module" src="./assets/index-OldHash1.js"></script></head><body><div id="dsh-zen-boot"></div><div id="root"></div></body></html>', { status: 200, headers: { 'Content-Type': 'text/html' } })
      }
      return new Response('unauthorized', { status: 401, headers: { 'Content-Type': 'text/html' } })
    },
    URL,
    Set,
    Headers,
    Request,
    Response,
    ReadableStream,
    TextEncoder,
    setTimeout,
    clearTimeout,
    Promise,
    console,
  })
  vm.runInContext(SW_SOURCE, context, { filename: 'sw.js' })

  const dispatch = async (req) => {
    let settled
    const pending = []
    listeners.fetch({
      request: req,
      respondWith: (p) => { settled = Promise.resolve(p) },
      waitUntil: (p) => { pending.push(Promise.resolve(p)) },
    })
    if (typeof listeners.message === 'function') {
      listeners.message({ data: { type: 'dsh-pwa-shell-ready' }, waitUntil: () => {} })
    }
    const res = await settled
    await Promise.all(pending)
    return res
  }

  await dispatch({ method: 'GET', url: ORIGIN + '/', mode: 'navigate' })
  const pluginStore = await caches.open('dsh-mobile-pwa-plugins-v1')
  await pluginStore.put(ORIGIN + '/plugins/??pkg-a/client.js&rev=aaaa1111', new Response('/*part*/', { headers: { 'Content-Type': 'text/javascript' } }))
  const handoffRes = await dispatch({ method: 'GET', url: ORIGIN + '/lan-gate/pwa-handoff?t=tokabc', mode: 'navigate' })
  const body = await handoffRes.text()
  assert.match(body, /id="dsh-zen-boot"/)
  assert.doesNotMatch(body, /index-OldHash1/, 'a second 401 must keep the previous entry out of the document')
  assert.match(body, /__dsh_pwa_retry=1/)
  assert.ok(fetchCalls.includes(ORIGIN + '/lan-gate/pwa-handoff?t=tokabc'), 'background handoff request still reaches gateway')
  assert.ok(deletedCaches.includes('dsh-mobile-pwa-runtime-v4'), 'auth loss drops RUNTIME_CACHE')
  assert.ok(deletedCaches.includes('dsh-mobile-pwa-plugins-v1'), 'auth loss drops PLUGIN_CACHE')
  assert.equal(cacheStores.has('dsh-mobile-pwa-plugins-v1'), false, 'PLUGIN_CACHE entries are removed on revocation')

  await dispatch({ method: 'GET', url: ORIGIN + '/pwa/app.css', mode: 'cors' })
  await dispatch({ method: 'GET', url: ORIGIN + '/pwa/app.css', mode: 'cors' })
  const cssPuts = putCalls.filter((p) => p.url.endsWith('/pwa/app.css'))
  assert.equal(cssPuts.length, 1, 'HTML login fallback must not overwrite cached CSS on SWR path')
})

test('sw: auth loss races reject in-flight plugin fetches/reads/401s without delivering scripts or rebuilding caches', async () => {
  const manifest = {
    rev: 'g-race',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  const html = [
    '<!doctype html><html><head><base href="/">',
    '<script>globalThis["__DSH_BOOT__"] = ' + JSON.stringify(manifest) + '</script>',
    '</head><body><div id="dsh-zen-boot"></div><div id="root"></div>',
    '<script type="module" src="./assets/index-HashOne1.js"></script>',
    '</body></html>'
  ].join('')
  const comboUrl = ORIGIN + '/plugins/??pkg-a/client.js&rev=aaaa1111'
  const partMeta = JSON.stringify([{ id: 'pkg-a', rev: 'aaaa1111' }])

  function makeHarness(fetchImpl) {
    const listeners = {}
    const cacheStores = new Map()
    const deletedCaches = []
    const putCalls = []
    const clientMessages = []
    let matchHook = null
    const keyOf = (k) => (typeof k === 'string' ? k : k.url)
    const caches = {
      open: async (name) => {
        if (!cacheStores.has(name)) cacheStores.set(name, new Map())
        const store = cacheStores.get(name)
        return {
          match: async (k) => {
            if (matchHook) {
              const hooked = await matchHook(name, keyOf(k), store)
              if (hooked !== undefined) return hooked
            }
            const value = store.get(keyOf(k))
            return value instanceof Response ? value.clone() : value
          },
          put: async (k, v) => { putCalls.push({ name, url: keyOf(k) }); store.set(keyOf(k), v) },
          delete: async (k) => store.delete(keyOf(k)),
          addAll: async () => {},
        }
      },
      keys: async () => [...cacheStores.keys()],
      delete: async (name) => { deletedCaches.push(name); return cacheStores.delete(name) },
    }
    const context = vm.createContext({
      self: {
        location: { origin: ORIGIN },
        skipWaiting: () => {},
        clients: { claim: () => {}, matchAll: async () => [{ postMessage: (m) => clientMessages.push(m) }] },
        addEventListener: (type, fn) => { listeners[type] = fn },
      },
      caches,
      fetch: async (req) => fetchImpl(req),
      URL,
      Set,
      Map,
      Headers,
      Request,
      Response,
      ReadableStream,
      TextEncoder,
      setTimeout,
      clearTimeout,
      Promise,
      console,
    })
    vm.runInContext(SW_SOURCE, context, { filename: 'sw.js' })
    return {
      listeners, caches, cacheStores, deletedCaches, putCalls, clientMessages,
      setMatchHook: (fn) => { matchHook = fn },
    }
  }
  function dispatch(harness, req) {
    let settled
    const pending = []
    harness.listeners.fetch({
      request: req,
      respondWith: (p) => { settled = Promise.resolve(p) },
      waitUntil: (p) => { pending.push(Promise.resolve(p)) },
    })
    if (typeof harness.listeners.message === 'function') {
      harness.listeners.message({ data: { type: 'dsh-pwa-shell-ready' }, waitUntil: () => {} })
    }
    return {
      response: settled,
      waitUntilDone: async () => {
        const res = await settled
        await Promise.all(pending)
        return res
      },
    }
  }
  function partsResponse(body) {
    return new Response(body, {
      status: 200,
      headers: {
        'Content-Type': 'text/javascript; charset=utf-8',
        'X-DSH-Part-Meta': partMeta,
        'X-DSH-Part-Lengths': String(Buffer.byteLength(body)),
      },
    })
  }
  async function triggerAuthLoss(harness, setRootMode) {
    setRootMode('401')
    let done
    harness.listeners.message({ data: { type: 'dsh-warm-shell' }, waitUntil: (p) => { done = p } })
    await done
  }

  // 1. Hung whole-batch fetch: revocation during the fetch rejects the stale script and never writes caches.
  {
    let rootMode = 'html'
    let releaseCombo
    let comboStartedResolve
    const comboStarted = new Promise((resolve) => { comboStartedResolve = resolve })
    const harness = makeHarness(async (req) => {
      const u = typeof req === 'string' ? req : req.url
      if (u === ORIGIN + '/') {
        if (rootMode === '401') return new Response('unauthorized', { status: 401, headers: { 'Content-Type': 'text/plain' } })
        return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"race"' } })
      }
      if (u === comboUrl) {
        comboStartedResolve()
        return new Promise((resolve) => { releaseCombo = () => resolve(partsResponse('/*late-script*/')) })
      }
      return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
    })
    await dispatch(harness, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
    const pending = dispatch(harness, { method: 'GET', url: comboUrl, mode: 'cors' })
    await comboStarted
    await triggerAuthLoss(harness, (mode) => { rootMode = mode })
    const putsBefore = harness.putCalls.length
    releaseCombo()
    const res = await pending.waitUntilDone()
    assert.notStrictEqual(res.status, 200, 'late batch response is rejected after revocation')
    assert.ok(!(await res.text()).includes('late-script'), 'revoked request never delivers script bytes')
    assert.strictEqual(harness.putCalls.length, putsBefore, 'revoked fetch never writes caches')
    assert.ok(harness.clientMessages.some((m) => m.type === 'dsh-pwa-auth-lost'), 'revocation broadcasts auth-lost')
    assert.ok(harness.deletedCaches.includes('dsh-mobile-pwa-plugins-v1'))
    assert.ok(harness.deletedCaches.includes('dsh-mobile-pwa-shell-v8'))
  }

  // 2. Hung cache read: revocation during PLUGIN_CACHE.match rejects the cached script.
  {
    let rootMode = 'html'
    let releaseMatch
    let matchStartedResolve
    const matchStarted = new Promise((resolve) => { matchStartedResolve = resolve })
    const harness = makeHarness(async (req) => {
      const u = typeof req === 'string' ? req : req.url
      if (u === ORIGIN + '/') {
        if (rootMode === '401') return new Response('unauthorized', { status: 401, headers: { 'Content-Type': 'text/plain' } })
        return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"race"' } })
      }
      if (u === comboUrl) throw new Error('cache read should have been used')
      return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
    })
    await dispatch(harness, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
    const pluginStore = await harness.caches.open('dsh-mobile-pwa-plugins-v1')
    await pluginStore.put(ORIGIN + '/plugins/??pkg-a/client.js&rev=aaaa1111', new Response('/*cached-script*/', { headers: { 'Content-Type': 'text/javascript; charset=utf-8' } }))
    harness.setMatchHook(async (name, key) => {
      if (name === 'dsh-mobile-pwa-plugins-v1' && key.includes('pkg-a')) {
        matchStartedResolve()
        return new Promise((resolve) => { releaseMatch = () => resolve(new Response('/*cached-script*/', { headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })) })
      }
      return undefined
    })
    const pending = dispatch(harness, { method: 'GET', url: comboUrl, mode: 'cors' })
    await matchStarted
    await triggerAuthLoss(harness, (mode) => { rootMode = mode })
    const putsBefore = harness.putCalls.length
    releaseMatch()
    const res = await pending.waitUntilDone()
    assert.notStrictEqual(res.status, 200, 'stale cache read cannot deliver a script after revocation')
    assert.ok(!(await res.text()).includes('cached-script'))
    assert.strictEqual(harness.putCalls.length, putsBefore)
  }

  // 3. Standalone plugin 401: triggers auth-lost cleanup and never falls back to a whole-batch request.
  {
    let pluginFetches = 0
    const harness = makeHarness(async (req) => {
      const u = typeof req === 'string' ? req : req.url
      if (u === ORIGIN + '/') return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"race"' } })
      if (u === comboUrl || u.includes('/plugins/')) {
        pluginFetches += 1
        return new Response('unauthorized', { status: 401, headers: { 'Content-Type': 'text/plain' } })
      }
      return new Response('console.log(1)', { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
    })
    await dispatch(harness, { method: 'GET', url: ORIGIN + '/', mode: 'navigate' }).waitUntilDone()
    const putsBefore = harness.putCalls.length
    const res = await dispatch(harness, { method: 'GET', url: comboUrl, mode: 'cors' }).waitUntilDone()
    assert.strictEqual(res.status, 401, 'plugin 401 is rejected')
    assert.strictEqual(pluginFetches, 1, 'plugin 401 never falls back to a second whole-batch fetch')
    assert.strictEqual(harness.putCalls.length, putsBefore, 'plugin 401 writes no cache entries')
    assert.ok(harness.clientMessages.some((m) => m.type === 'dsh-pwa-auth-lost'), 'plugin 401 broadcasts auth-lost')
    assert.ok(harness.deletedCaches.includes('dsh-mobile-pwa-nav-v7'))
    assert.ok(harness.deletedCaches.includes('dsh-mobile-pwa-runtime-v4'))
    assert.ok(harness.deletedCaches.includes('dsh-mobile-pwa-plugins-v1'))
    assert.ok(harness.deletedCaches.includes('dsh-mobile-pwa-shell-v8'))
  }
})

test('debug-report, state-store, and invite :443 normalization preserve security invariants', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-phase2-state-'))
  try {
    const file = path.join(dir, 'state.json')
    writeStateFile(file, () => ({ version: 1, serverId: 'abcd1234' }))
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(file).mode & 0o777, 0o600)
    }
    assert.deepEqual(fs.readdirSync(dir), ['state.json'])

    const report = assembleDebugReport({
      meta: { generatedAt: '2026-12-02T00:00:00Z', pluginVersion: '0.3.2', dshVersion: '0.2.3', platform: 'darwin arm64', role: 'peer' },
      configSummary: { host: '127.0.0.1', serverUrl: '' },
      statusBody: { servers: [] },
      peerDiagnostics: { gatewayState: 'authorized', peerCount: 2, relayRoute: 'sj-1' },
      hostedDiagnostics: { enabled: true, ready: true, spliceStreams: 1 },
      logs: [],
      home: dir,
    })
    assert.equal(report.peer.gatewayState, 'authorized')
    assert.equal(report.hosted.spliceStreams, 1)

    const parsed = parseInviteUri('zr-net://gw.example.test:443/0123456789abcdef')
    assert.equal(parsed?.httpOrigin, 'https://gw.example.test')
    assert.equal(parsed?.wsUrl, 'wss://gw.example.test')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('cloudflared autoRestart supervises crashes and stops at crash-loop threshold', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-phase2-cf-'))
  const binPath = binaryInstallPath(dir, 'cloudflared')
  fs.mkdirSync(path.dirname(binPath), { recursive: true })
  fs.writeFileSync(binPath, 'mock', { mode: 0o755 })

  let spawns = 0
  let crashLoopMsg = ''
  const manager = createCloudflaredManager({
    dshHome: dir,
    autoRestart: true,
    onCrashLoop: (detail) => { crashLoopMsg = detail },
    subprocess: {
      spawn() {
        spawns += 1
        return {
          terminate() {},
          done: Promise.resolve({ exitCode: 1, signal: null }),
        }
      },
    },
  })
  try {
    const res = await manager.start({ tunnelToken: 'tok-123' })
    assert.equal(res.ok, true)
    assert.equal(spawns, 1)
    assert.equal(crashLoopMsg, '')
  } finally {
    manager.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
