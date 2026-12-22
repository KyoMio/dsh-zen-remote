'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')

const ROOT = path.resolve(__dirname, '..')
const { PeerArqSession } = require(path.join(ROOT, 'lib/peer/arq.js'))
const { PeerFrameType } = require(path.join(ROOT, 'lib/peer/wire.js'))
const { createRelayPool } = require(path.join(ROOT, 'lib/relay-pool.js'))
const { installIntercept } = require(path.join(ROOT, 'lib/intercept.js'))
const {
  subscribeBodyMutations,
  recordTouchesSelector,
  recordTargetInside,
} = require(path.join(ROOT, 'src/client/dom-observer.ts'))

test('#3 lan-gate-server uses async zlib.gzip on request paths and pre-compresses PWA assets at startup with ETag/304', () => {
  const src = fs.readFileSync(path.join(ROOT, 'lan-gate-server.cjs'), 'utf8')
  const gzipSyncMatches = src.match(/zlib\.gzipSync\(/g) || []
  assert.equal(gzipSyncMatches.length, 1, 'zlib.gzipSync should only be used once at startup in PWA_ASSET_CACHE')
  assert.equal(src.includes('function maybeGzipAsync('), true, 'async gzip helper present')
  assert.equal(src.includes('pwaAssetCache'), true, 'startup PWA asset cache present')
  assert.equal(src.includes('304'), true, '304 Not Modified handling present')
})

test('#4 pwa/inject.js skips additive streaming mutations, coalesces removals, and disconnects on auth-lost', () => {
  const injectSrc = fs.readFileSync(path.join(ROOT, 'pwa/inject.js'), 'utf8')
  let innerTextReads = 0
  const observerInstances = []
  const timers = new Map()
  let nextTimerId = 1
  const winListeners = new Map()
  const swListeners = new Map()
  let bootElAttached = true

  let mounted = false
  const homeEl = {
    getAttribute: () => null,
    querySelector: (sel) => (sel === '[data-mobile-nav="home-row"]' ? { nodeType: 1 } : null),
  }
  const rootEl = {
    id: 'root',
    get childElementCount() {
      return mounted ? 3 : 0
    },
    get children() {
      return mounted ? [{ nodeType: 1 }] : []
    },
    get innerText() {
      innerTextReads += 1
      return mounted ? 'Hello assistant streaming content' : ''
    },
    querySelector: (sel) => (mounted && sel === '[data-mobile-nav="home"]' ? homeEl : null),
  }

  const bootMsg = { textContent: 'Loading...' }
  const bootAction = { addEventListener() {}, hidden: true, style: {} }
  const bootEl = {
    id: 'dsh-zen-boot',
    style: {},
    getAttribute: () => null,
    setAttribute() {},
    removeAttribute() {},
    appendChild() {},
    querySelector: (sel) => (sel && (sel.includes('retry') || sel.includes('action')) ? bootAction : bootMsg),
    remove() {
      bootElAttached = false
    },
  }

  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb
      this.connected = false
      this.target = null
      observerInstances.push(this)
    }
    observe(target, opts) {
      this.connected = true
      this.target = target
      this.opts = opts
    }
    disconnect() {
      this.connected = false
    }
    trigger(records) {
      if (this.connected) this.cb(records)
    }
  }

  const fakeWindow = {
    innerWidth: 390,
    location: { origin: 'https://example.test', pathname: '/', search: '', hash: '', replace() {} },
    navigator: {
      standalone: true,
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15',
      maxTouchPoints: 5,
      serviceWorker: {
        controller: null,
        register: () => Promise.resolve({}),
        addEventListener(type, fn) {
          if (!swListeners.has(type)) swListeners.set(type, [])
          swListeners.get(type).push(fn)
        },
      },
    },
    matchMedia: (q) => ({ matches: !String(q).includes('min-width: 1024') }),
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, [])
      winListeners.get(type).push(fn)
    },
    removeEventListener() {},
    dispatchEvent(ev) {
      for (const fn of winListeners.get(ev.type) || []) fn(ev)
    },
    setTimeout(fn, ms) {
      const id = nextTimerId++
      timers.set(id, { fn, ms })
      return id
    },
    clearTimeout(id) {
      timers.delete(id)
    },
    setInterval: () => 1,
    clearInterval: () => {},
    MutationObserver: FakeMutationObserver,
    CustomEvent: class CustomEvent {
      constructor(type, init) {
        this.type = type
        this.detail = init && init.detail
      }
    },
  }

  const fakeDocument = {
    readyState: 'complete',
    documentElement: {
      dataset: {},
      setAttribute() {},
      removeAttribute() {},
      getAttribute: () => null,
      classList: { add() {}, remove() {} },
    },
    head: { appendChild() {} },
    body: {
      appendChild() {},
      querySelector: () => null,
      contains: (el) => (el === bootEl ? bootElAttached : true),
    },
    getElementById(id) {
      if (id === 'root') return rootEl
      if (id === 'dsh-zen-boot') return bootElAttached ? bootEl : null
      if (id === 'dsh-zen-boot-msg') return bootMsg
      return null
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: (tag) => {
      if (tag === 'div') return bootEl
      return {
        setAttribute() {},
        appendChild() {},
        style: {},
        addEventListener() {},
        remove() {},
      }
    },
    addEventListener() {},
    removeEventListener() {},
  }

  const sandbox = {
    window: fakeWindow,
    self: fakeWindow,
    document: fakeDocument,
    navigator: fakeWindow.navigator,
    location: fakeWindow.location,
    MutationObserver: FakeMutationObserver,
    CustomEvent: fakeWindow.CustomEvent,
    setTimeout: fakeWindow.setTimeout,
    clearTimeout: fakeWindow.clearTimeout,
    setInterval: fakeWindow.setInterval,
    clearInterval: fakeWindow.clearInterval,
    console,
    Date,
    Math,
    URL,
    Promise,
  }
  vm.runInNewContext(injectSrc, sandbox)

  // Simulate React mounting #root after boot shell was shown
  const guardObserver = observerInstances.find((obs) => obs.target === rootEl && obs.connected)
  assert.ok(guardObserver, 'boot guardObserver attached to #root while mounting')
  mounted = true
  guardObserver.trigger([{ type: 'childList', addedNodes: [{ nodeType: 1 }], removedNodes: [] }])

  const rootObserver = observerInstances.find((obs) => obs !== guardObserver && obs.target === rootEl && obs.connected)
  assert.ok(rootObserver, 'postMountObserver attached to #root')

  innerTextReads = 0
  // 50 additive streaming mutations on a healthy mounted root -> 0 innerText reads
  for (let i = 0; i < 50; i += 1) {
    rootObserver.trigger([
      { type: 'childList', addedNodes: [{ nodeType: 1 }], removedNodes: [] },
    ])
  }
  assert.equal(innerTextReads, 0, 'additive streaming mutations must not read root.innerText')

  // 20 structural removal mutations -> coalesced to a single scheduled check
  const timersBefore = timers.size
  for (let i = 0; i < 20; i += 1) {
    rootObserver.trigger([
      { type: 'childList', addedNodes: [], removedNodes: [{ nodeType: 1 }] },
    ])
  }
  assert.equal(innerTextReads, 0, 'removals are coalesced behind 250ms timer')
  assert.equal(timers.size - timersBefore, 1, '20 removals schedule only 1 coalesced timer')

  // Fire the coalesced timer -> exactly 1 syncPostMountBlankState() check (far fewer than 20 uncoalesced checks)
  const scheduled = [...timers.values()].find((entry) => entry.ms === 250)
  assert.ok(scheduled, '250ms coalesced timer scheduled')
  scheduled.fn()
  assert.ok(innerTextReads > 0 && innerTextReads <= 2, `coalesced timer performs 1 check (<=2 property reads), saw ${innerTextReads}`)

  // Auth-lost via serviceWorker message disconnects postMountObserver
  for (const fn of swListeners.get('message') || []) {
    fn({ data: { type: 'dsh-pwa-auth-lost' } })
  }
  assert.equal(rootObserver.connected, false, 'dsh-pwa-auth-lost disconnects postMountObserver')
})

test('#6 PeerArqSession queue compaction, circular telemetry ring, and batched SACK settlement', async () => {
  let now = 1000
  const timers = new Map()
  let tid = 1
  const clock = {
    now: () => now,
    setTimeout(fn, ms) {
      const id = tid++
      timers.set(id, { fn, at: now + ms })
      return id
    },
    clearTimeout(id) {
      timers.delete(id)
    },
  }

  const sent = []
  const sender = new PeerArqSession({
    clock,
    chunkSize: 64,
    windowSize: 64,
    telemetryWindowMs: 10_000,
    sendFrame(type, sid, payload, ack) {
      sent.push({ type, sid, payload: Buffer.from(payload), ack })
      return sid % 2 === 0 ? 'line-a' : 'line-b'
    },
  })

  // Queue > 512 chunks to exercise cursor compaction
  const writePromises = []
  for (let i = 0; i < 600; i += 1) {
    writePromises.push(sender.write(2, Buffer.alloc(64, i & 0xff)))
  }
  assert.ok(sender.queuedTotal() > 500, 'chunks queued beyond window')

  // Settle in batches using cumulative ACK + SACK bitmap
  let cum = 0
  while (cum < 600) {
    const next = Math.min(600, cum + 32)
    const bitmap = Buffer.alloc(8)
    if (next + 5 < 600) {
      bitmap[0] = 0b0001_1110
    }
    sender.handleFrame(PeerFrameType.SACK, 2, bitmap, next)
    cum = next
  }
  await Promise.all(writePromises)
  assert.equal(sender.queuedTotal(), 0, 'queue completely drained and compacted')
  assert.equal(sender.inflightTotal(), 0, 'all inflight frames settled')

  // Push > 4096 frames into telemetry ring within window (await microtasks to release pendingWrites)
  const sender2 = new PeerArqSession({
    clock,
    chunkSize: 16,
    windowSize: 128,
    telemetryWindowMs: 60_000,
    sendFrame(_type, sid) {
      return sid === 2 ? 'line-a' : 'line-b'
    },
  })
  let batch = []
  for (let i = 0; i < 4500; i += 1) {
    const sid = i % 2 === 0 ? 2 : 4
    batch.push(sender2.write(sid, Buffer.alloc(16, 1)))
    if (i % 64 === 63) {
      const ackCount = Math.floor((i + 1) / 2)
      sender2.handleFrame(PeerFrameType.ACK, 2, Buffer.alloc(0), ackCount)
      sender2.handleFrame(PeerFrameType.ACK, 4, Buffer.alloc(0), ackCount)
      await Promise.all(batch)
      batch = []
    }
  }
  sender2.handleFrame(PeerFrameType.ACK, 2, Buffer.alloc(0), 2250)
  sender2.handleFrame(PeerFrameType.ACK, 4, Buffer.alloc(0), 2250)
  await Promise.all(batch)

  const telAll = sender2.telemetry()
  assert.equal(telAll.sentFrames, 4096, 'telemetry ring caps at 4096 entries')
  sender2.forgetTelemetry('line-a')
  const telAfterForget = sender2.telemetry()
  assert.equal(telAfterForget.sentFrames, sender2.telemetry('line-b').sentFrames, 'forgetTelemetry(line) retains only other lines')
  assert.equal(sender2.telemetry('line-a').sentFrames, 0)
  sender.closeAll()
  sender2.closeAll()
})

test('#7 RelayPool.probeAndRestoreAll probes offline servers in parallel with bounded concurrency (cap 8)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pool-perf-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const stateFile = path.join(dir, 'zen-remote-state.json')

  let activeProbes = 0
  let maxConcurrentProbes = 0
  const restored = []

  let nextClientIdx = 0
  const pool = createRelayPool({
    stateFile,
    computeOwnFingerprints: () => ({}),
    getMaxServers: () => 12,
    createClient() {
      const idx = nextClientIdx++
      const client = {
        state: 'offline',
        serverUrl: `https://peer-${idx}.test`,
        handshakeInfo: undefined,
        async connect() {},
        disconnect() {},
        start() {},
        stop() {},
        reconnect() {},
        networkRestored() {
          restored.push(idx)
          client.state = 'online'
          return true
        },
        credentialsChanged() {},
        queueDeviceName() {},
        async probeHealth() {
          activeProbes += 1
          if (activeProbes > maxConcurrentProbes) maxConcurrentProbes = activeProbes
          await new Promise((r) => setTimeout(r, idx < 4 ? 10 : 60))
          activeProbes -= 1
          return idx < 6
        },
        subscribe: () => () => {},
        onStateChange: () => () => {},
        onEvent: () => () => {},
        invoke: async () => ({}),
      }
      return client
    },
  })

  for (let i = 0; i < 12; i += 1) {
    const res = await pool.pair({ serverUrl: `https://peer-${i}.test`, token: 'a'.repeat(43) })
    assert.equal(res.ok, true)
  }

  const startedAt = Date.now()
  await pool.probeAndRestoreAll()
  const elapsed = Date.now() - startedAt

  assert.ok(maxConcurrentProbes > 1, `expected parallel probes, saw max concurrency ${maxConcurrentProbes}`)
  assert.ok(maxConcurrentProbes <= 8, `expected concurrency <= 8, saw ${maxConcurrentProbes}`)
  assert.equal(restored.length, 6, 'all 6 reachable servers restored')
  assert.ok(elapsed < 400, `parallel probes should finish well under serial 520ms (took ${elapsed}ms)`)
  pool.stop()
})

test('#8 installIntercept merged RPC runs local and remote concurrently, skips cursor, and returns local failure immediately', async () => {
  let localResolved = false
  let remoteStartedBeforeLocal = false
  let remoteCalls = 0
  let localDelayMs = 40
  let localShouldFail = false
  let remotePendingResolve

  const gateway = {
    async dispatchRpc(endpoint) {
      await new Promise((r) => setTimeout(r, localDelayMs))
      localResolved = true
      if (localShouldFail) return { ok: false, error: { code: 'local-err', message: 'boom' } }
      if (endpoint === 'session/list') {
        return { ok: true, value: { sessions: [{ id: 'local-1' }] } }
      }
      return { ok: true, value: {} }
    },
    dispatchStream: () => ({}),
  }

  const relay = {
    state: 'online',
    handshakeInfo: { serverId: '11223344', serverName: 'RemoteBox', capabilities: {} },
    async invoke(ns, method) {
      remoteCalls += 1
      if (!localResolved) remoteStartedBeforeLocal = true
      if (localShouldFail) {
        return new Promise((resolve) => {
          remotePendingResolve = resolve
        })
      }
      await new Promise((r) => setTimeout(r, 40))
      if (ns === 'session' && method === 'list') {
        return { sessions: [{ id: 'remote-1' }] }
      }
      return {}
    },
    onStateChange: () => () => {},
    onEvent: () => () => {},
  }

  const handle = installIntercept({
    raw: gateway,
    relay,
    getServerId: () => '11223344',
    lang: () => 'en',
  })
  try {
    // 1. Concurrent execution: remote starts before local finishes
    const t0 = Date.now()
    const res = await gateway.dispatchRpc('session/list', { args: { _request: {} } }, undefined, undefined)
    const elapsed = Date.now() - t0
    assert.equal(remoteStartedBeforeLocal, true, 'remote invoke started before local dispatchRpc settled')
    assert.equal(res.ok, true)
    assert.ok(elapsed < 75, `expected overlapped ~40ms instead of serial ~80ms (took ${elapsed}ms)`)

    // 2. Cursor guard: paginated session/list does NOT call remote
    const callsBeforeCursor = remoteCalls
    localResolved = false
    const cursorRes = await gateway.dispatchRpc('session/list', { args: { _request: { cursor: 'page-2' } } }, undefined, undefined)
    assert.equal(cursorRes.ok, true)
    assert.equal(remoteCalls, callsBeforeCursor, 'cursor request must not invoke remote')

    // 3. Local failure returns immediately without awaiting hanging remote promise
    localShouldFail = true
    localDelayMs = 5
    const failRes = await gateway.dispatchRpc('session/list', { args: { _request: {} } }, undefined, undefined)
    assert.equal(failRes.ok, false)
    assert.equal(failRes.error.code, 'local-err')
    if (remotePendingResolve) remotePendingResolve({ sessions: [] })
  } finally {
    handle.uninstall()
  }
})

test('#9 shared dom-observer uses one body MutationObserver, filters streaming mutations, and disconnects at zero', () => {
  const createdObservers = []
  class FakeObserver {
    constructor(cb) {
      this.cb = cb
      this.connected = false
      this.init = null
      createdObservers.push(this)
    }
    observe(_target, init) {
      this.connected = true
      this.init = init
    }
    disconnect() {
      this.connected = false
    }
  }

  const origDoc = global.document
  const origMO = global.MutationObserver
  try {
    global.MutationObserver = FakeObserver
    global.document = { body: { nodeType: 1 }, documentElement: { nodeType: 1 } }

    let modalHits = 0
    let menuHits = 0

    const off1 = subscribeBodyMutations({
      attributes: ['aria-modal'],
      match: (rec) => rec.type === 'attributes' || recordTouchesSelector(rec, '[aria-modal="true"]'),
      onMutation: () => {
        modalHits += 1
      },
    })
    const off2 = subscribeBodyMutations({
      attributes: ['disabled'],
      match: (rec) =>
        rec.type === 'attributes'
          ? recordTargetInside(rec, '[data-context-menu]')
          : recordTouchesSelector(rec, '[data-context-menu]', '[data-context-menu]'),
      onMutation: () => {
        menuHits += 1
      },
    })

    const activeObservers = createdObservers.filter((obs) => obs.connected)
    assert.equal(activeObservers.length, 1, 'exactly one active MutationObserver on document.body')
    const active = activeObservers[0]

    const pNode = { nodeType: 1, matches: () => false, querySelector: () => null, closest: () => null }
    active.cb([{ type: 'childList', target: pNode, addedNodes: [pNode], removedNodes: [] }])
    assert.equal(modalHits, 0, 'unrelated streaming mutation does not trigger modal subscriber')
    assert.equal(menuHits, 0, 'unrelated streaming mutation does not trigger menu subscriber')

    const modalNode = {
      nodeType: 1,
      matches: (sel) => sel.includes('aria-modal'),
      querySelector: () => null,
      closest: () => null,
    }
    active.cb([{ type: 'childList', target: pNode, addedNodes: [modalNode], removedNodes: [] }])
    assert.equal(modalHits, 1, 'modal subscriber triggered on modal addition')
    assert.equal(menuHits, 0, 'menu subscriber still skipped on modal addition')

    off1()
    off2()
    assert.equal(
      createdObservers.filter((obs) => obs.connected).length,
      0,
      'shared MutationObserver disconnects when subscriber count reaches 0',
    )
  } finally {
    global.document = origDoc
    global.MutationObserver = origMO
  }
})

test('#11 pwa/sw.js bounds concurrent fetches and hoists caches.open in batch helpers', async () => {
  const swSrc = fs.readFileSync(path.join(ROOT, 'pwa/sw.js'), 'utf8')
  let cacheOpenCalls = 0
  let activeFetches = 0
  let maxActiveFetches = 0

  const fakeCache = {
    async match() {
      return undefined
    },
    async put() {},
    async keys() {
      return []
    },
    async delete() {
      return true
    },
  }

  const sandbox = {
    self: {
      location: { origin: 'https://example.test' },
      addEventListener() {},
      skipWaiting: async () => {},
      clients: { claim: async () => {}, matchAll: async () => [] },
    },
    caches: {
      async open() {
        cacheOpenCalls += 1
        return fakeCache
      },
      async keys() {
        return []
      },
      async delete() {
        return true
      },
    },
    async fetch() {
      activeFetches += 1
      if (activeFetches > maxActiveFetches) maxActiveFetches = activeFetches
      await new Promise((r) => setTimeout(r, 15))
      activeFetches -= 1
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'application/javascript']]),
        clone() {
          return this
        },
        async arrayBuffer() {
          return new Uint8Array([1, 2, 3]).buffer
        },
      }
    },
    URL,
    Headers: Map,
    Response: class Response {
      constructor(body, init) {
        this.body = body
        this.status = (init && init.status) || 200
        this.ok = this.status >= 200 && this.status < 300
        this.headers = new Map(Object.entries((init && init.headers) || {}))
      }
      clone() {
        return this
      }
    },
    crypto: require('node:crypto').webcrypto,
    Promise,
    Set,
    Map,
    Array,
    Math,
    Date,
    setTimeout,
    clearTimeout,
    console,
  }
  sandbox.globalThis = sandbox

  vm.runInNewContext(
    `${swSrc}\n;globalThis.__testExports = { runBoundedPool, fetchMissingDirect, getEpoch: () => pairingEpoch };`,
    sandbox,
  )

  const epoch = sandbox.__testExports.getEpoch()
  const cryptoNode = require('node:crypto')
  const payloadBytes = new Uint8Array([1, 2, 3])
  const payloadHash = cryptoNode.createHash('sha256').update(payloadBytes).digest('hex')
  const misses = Array.from({ length: 12 }, (_, i) => ({
    entry: { id: `p${i}`, rev: payloadHash, sha256: payloadHash },
    cacheKey: `/api/plugin-assets/p${i}/index.js`,
  }))
  const res = await sandbox.__testExports.fetchMissingDirect(misses, null, epoch)
  assert.equal(res.map.size, 12, 'all 12 missing assets fetched')
  assert.ok(maxActiveFetches > 1, `expected parallel direct fetches, saw max ${maxActiveFetches}`)
  assert.ok(maxActiveFetches <= 6, `expected concurrency <= 6, saw ${maxActiveFetches}`)
  assert.equal(cacheOpenCalls, 1, `expected caches.open called once per batch, saw ${cacheOpenCalls}`)
})
