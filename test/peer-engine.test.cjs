'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const dgram = require('node:dgram')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const { createHash } = require('node:crypto')
const { EventEmitter } = require('node:events')
const { pathToFileURL } = require('node:url')
const { createCleanupStack } = require('./helpers/cleanup.cjs')
const { waitFor } = require('./helpers/wait.cjs')

const { createPeerEngine, arqProfileForPath, parsePeerTuning, DEFAULT_PEER_TUNING } = require('../lib/peer/engine.js')
const { PeerPunchManager, DELAYED_COORDINATE_HOLD_GRACE_MS } = require('../lib/peer/punch.js')
const { generatePeerIdentity } = require('../lib/peer/crypto.js')
const { PeerFrameType, decodeFrameHeader } = require('../lib/peer/wire.js')
const { PeerMux } = require('../lib/peer/mux.js')
const { createRelayPool } = require('../lib/relay-pool.js')
const {
  ensurePeerIdentity,
  readPeerNetwork,
  readPeerRevokedNotice,
  writePeerNetwork,
  writePeerRevokedNotice,
} = require('../lib/state-store.js')
const {
  PEER_WIRE_COMPAT_LEVEL,
  INFERRED_LEGACY_GATEWAY_VERSION,
  parseSemver,
  compareSemver,
  evaluatePeerVersionSync,
  sanitizeConsoleOrigin,
  versionDismissKey,
} = require('../lib/peer/version-sync.js')

const INDEX_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'index.js')).href
const NET_ID = '0123456789abcdef'
const KEEPALIVE_MS = 3500
const PONG_DELAY_MS = 10

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const randomHex = (bytes) => crypto.randomBytes(bytes).toString('hex')

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function withTimeout(promise, ms, label) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} within ${ms}ms`)), ms)
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    clearTimeout(timer)
  }
}

function manualClock(initialMs = 0) {
  let now = initialMs
  let nextId = 1
  const timers = new Map()
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const id = nextId++
      timers.set(id, { at: now + ms, fn })
      return id
    },
    clearTimeout(id) {
      timers.delete(id)
    },
    setNow(value) {
      now = value
    },
    advance(ms) {
      const target = now + ms
      for (;;) {
        let best = null
        for (const [id, t] of timers) {
          if (t.at > target) continue
          if (!best || t.at < best.t.at || (t.at === best.t.at && id < best.id)) best = { id, t }
        }
        if (!best) break
        now = Math.max(now, best.t.at)
        timers.delete(best.id)
        best.t.fn()
      }
      now = target
    },
    advanceUntil(predicate, maxMs) {
      const target = now + maxMs
      while (!predicate()) {
        let best = null
        for (const [id, t] of timers) {
          if (t.at > target) continue
          if (!best || t.at < best.t.at || (t.at === best.t.at && id < best.id)) best = { id, t }
        }
        if (!best) { now = target; break }
        now = Math.max(now, best.t.at)
        timers.delete(best.id)
        best.t.fn()
      }
      return predicate()
    },
    pendingCount: () => timers.size,
    pendingTimes: () => [...timers.values()].map((timer) => timer.at),
  }
}

function recordingClock() {
  const timers = []
  return {
    timers,
    now: () => Date.now(),
    setTimeout(fn, ms) {
      const handle = { fn, ms }
      timers.push(handle)
      return handle
    },
    clearTimeout(handle) {
      const index = timers.indexOf(handle)
      if (index >= 0) timers.splice(index, 1)
    },
  }
}

function fakePool() {
  return {
    mounted: [],
    maxServers: () => 8,
    mountVirtual(entry) {
      this.mounted.push(entry.entryId)
      return { displayName: entry.serverName }
    },
    unmountVirtual(entryId) {
      this.mounted = this.mounted.filter((id) => id !== entryId)
    },
    updateVirtualName() {
      return true
    },
  }
}

function readClientFrame(buf) {
  if (buf.length < 2) return null
  const opcode = buf[0] & 0x0f
  const masked = (buf[1] & 0x80) !== 0
  let len = buf[1] & 0x7f
  let off = 2
  if (len === 126) {
    if (buf.length < 4) return null
    len = buf.readUInt16BE(2)
    off = 4
  } else if (len === 127) {
    if (buf.length < 10) return null
    len = Number(buf.readBigUInt64BE(2))
    off = 10
  }
  const maskLen = masked ? 4 : 0
  if (buf.length < off + maskLen + len) return null
  let payload = buf.subarray(off + maskLen, off + maskLen + len)
  if (masked) {
    const mask = buf.subarray(off, off + 4)
    const out = Buffer.alloc(len)
    for (let i = 0; i < len; i++) out[i] = payload[i] ^ mask[i & 3]
    payload = out
  }
  return { opcode, payload, rest: buf.subarray(off + maskLen + len) }
}

function wsFrame(value) {
  const body = Buffer.from(JSON.stringify(value))
  if (body.length < 126) return Buffer.concat([Buffer.from([0x81, body.length]), body])
  const header = Buffer.alloc(4)
  header[0] = 0x81
  header[1] = 126
  header.writeUInt16BE(body.length, 2)
  return Buffer.concat([header, body])
}

async function openUdp() {
  const socket = dgram.createSocket('udp4')
  await new Promise((resolve, reject) => {
    const onError = (err) => reject(err)
    socket.once('error', onError)
    socket.bind({ port: 0, address: '127.0.0.1' }, () => {
      socket.removeListener('error', onError)
      resolve()
    })
  })
  return socket
}

function waitClose(socket) {
  return new Promise((resolve) => socket.once('close', resolve))
}

function endpointOf(socket) {
  const a = socket.address()
  return `${a.address}:${a.port}`
}

function buildResumeEngine(home, overrides = {}) {
  const stateFile = path.join(home, 'zen-remote-state.json')
  const socket = dgram.createSocket('udp4')
  socket.unref?.()
  const clock = recordingClock()
  const engine = createPeerEngine({
    stateFile,
    identity: ensurePeerIdentity(stateFile),
    relayPool: overrides.pool ?? fakePool(),
    relayHandler: () => undefined,
    relaySecret: () => 'secret',
    serverName: () => '测试机',
    udpSocket: socket,
    udpProbe: null,
    clock,
    log: overrides.log ?? (() => {}),
    ...(overrides.extra ?? {}),
  })
  return { engine, clock, socket, stateFile }
}

test('resumeFromState: unconfigured returns false; configured resumes; stop prevents resume', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-peer-resume-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))

  {
    const { engine, clock } = buildResumeEngine(home)
    assert.equal(engine.resumeFromState(), false)
    assert.equal(engine.status().gatewayState, 'unconfigured')
    assert.equal(engine.status().networkId, null)
    assert.deepEqual(clock.timers, [], 'no reconnect timer may arm without a network')
    engine.stop()
  }

  {
    const { engine, clock, socket, stateFile } = buildResumeEngine(home)
    writePeerNetwork(stateFile, {
      gatewayWsUrl: 'ws://127.0.0.1:9',
      gatewayHttpOrigin: 'http://127.0.0.1:9',
      networkId: NET_ID,
      joinedAt: 1,
    })
    assert.equal(engine.resumeFromState(), true)
    assert.equal(engine.status().networkId, NET_ID)
    await waitFor(() => clock.timers.length > 0, 'reconnect backoff armed')
    const state = engine.status().gatewayState
    assert.ok(state === 'connecting' || state === 'offline', `gatewayState advanced past unconfigured (got ${state})`)
    engine.stop()
    assert.equal(clock.timers.length, 0, 'stop() clears every armed timer')
    assert.ok(socket._handle === null || socket._handle === undefined, 'injected socket closed by stop()')
  }

  {
    const { engine, stateFile } = buildResumeEngine(home)
    writePeerNetwork(stateFile, {
      gatewayWsUrl: 'ws://127.0.0.1:9',
      gatewayHttpOrigin: 'http://127.0.0.1:9',
      networkId: NET_ID,
      joinedAt: 1,
    })
    engine.stop()
    assert.equal(engine.resumeFromState(), false)
  }
})

test('joinNetwork: repeated rejoin and leave+rejoin do not hang on self-managed UDP socket', async (t) => {
  const cleanup = createCleanupStack(t)
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-peer-rejoin-'))
  cleanup.rmTempDir(home)
  const stateFile = path.join(home, 'zen-remote-state.json')
  const clock = recordingClock()
  const engine = createPeerEngine({
    stateFile,
    identity: ensurePeerIdentity(stateFile),
    relayPool: fakePool(),
    relayHandler: () => undefined,
    relaySecret: () => 'secret',
    serverName: () => '测试机',
    udpProbe: null,
    clock,
    log: () => {},
  })
  cleanup.add(() => engine.stop())

  const withJoinTimeout = async (promise, label) => {
    let timer
    try {
      return await Promise.race([
        promise,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out`)), 1500) }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }
  const first = await withJoinTimeout(engine.joinNetwork('zr-net+insecure://127.0.0.1:9/0123456789abcdef#key-1'), 'first join')
  assert.deepEqual(first, { ok: true })
  assert.equal(engine.status().networkId, '0123456789abcdef')

  const second = await withJoinTimeout(
    engine.joinNetwork('zr-net+insecure://127.0.0.1:9/fedcba9876543210#key-2', undefined, {
      gatewayConsoleOrigin: 'https://console.example.com/path?ignored=1',
    }),
    'second join',
  )
  assert.deepEqual(second, { ok: true })
  assert.equal(engine.status().networkId, 'fedcba9876543210')
  assert.equal(readPeerNetwork(stateFile).gatewayConsoleOrigin, 'https://console.example.com')
  assert.equal(engine.status().gatewayConsoleOrigin, 'https://console.example.com')

  await engine.leaveNetwork()
  assert.equal(engine.status().gatewayState, 'unconfigured', 'stale ws close must not overwrite unconfigured after leaveNetwork')

  const third = await withJoinTimeout(engine.joinNetwork('zr-net+insecure://127.0.0.1:9/1111222233334444#key-3'), 'third join')
  assert.deepEqual(third, { ok: true })
  assert.equal(engine.status().networkId, '1111222233334444')
  assert.equal(readPeerNetwork(stateFile).gatewayConsoleOrigin, undefined)
  assert.equal(engine.status().gatewayConsoleOrigin, undefined)
})

test('PAS-3: everAdmitted/peerRevokedNotice persistence and leaveNetwork syncs or tolerates offline gateway', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-pas3-state-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const stateFile = path.join(home, 'zen-remote-state.json')
  const id = ensurePeerIdentity(stateFile)

  writePeerNetwork(stateFile, {
    gatewayWsUrl: 'ws://127.0.0.1:9',
    gatewayHttpOrigin: 'http://127.0.0.1:9',
    networkId: NET_ID,
    everAdmitted: true,
    joinedAt: 100,
  })
  assert.equal(readPeerNetwork(stateFile)?.everAdmitted, true)

  const notice = {
    deviceName: 'MacBook-Test',
    gatewayHost: 'http://127.0.0.1:19393',
    networkId: NET_ID,
    reason: 'removed from network',
    revokedAt: 200,
  }
  writePeerRevokedNotice(stateFile, notice)
  assert.deepEqual(readPeerRevokedNotice(stateFile), notice)
  assert.equal(readPeerNetwork(stateFile)?.everAdmitted, true)

  const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  raw.peerRevokedNotice = { deviceName: '   ', gatewayHost: 123 }
  fs.writeFileSync(stateFile, JSON.stringify(raw))
  assert.equal(readPeerRevokedNotice(stateFile), undefined)

  const postedUrls = []
  const engineOnline = createPeerEngine({
    stateFile,
    identity: id,
    relayPool: fakePool(),
    relayHandler: () => undefined,
    relaySecret: () => 'secret',
    serverName: () => 'MacBook-Test',
    udpProbe: null,
    clock: recordingClock(),
    fetchImpl: async (url, init) => {
      postedUrls.push({ url, body: JSON.parse(String(init?.body ?? '{}')) })
      return new Response(JSON.stringify({ ok: true, data: { removed: true } }), { status: 200 })
    },
  })
  try {
    const leavePromise = engineOnline.leaveNetwork()
    assert.equal(readPeerNetwork(stateFile), undefined, 'synchronous state clear before await')
    assert.equal(engineOnline.status().gatewayState, 'unconfigured')
    const res = await leavePromise
    assert.deepEqual(res, { ok: true, gatewaySynced: true })
    assert.equal(postedUrls.length, 1)
    assert.equal(postedUrls[0].url, 'http://127.0.0.1:9/peer/v1/leave')
    assert.equal(postedUrls[0].body.nodeId, id.nodeId)
    assert.equal(typeof postedUrls[0].body.signatureHex, 'string')
  } finally {
    engineOnline.stop()
  }

  writePeerNetwork(stateFile, {
    gatewayWsUrl: 'ws://127.0.0.1:9',
    gatewayHttpOrigin: 'http://127.0.0.1:9',
    networkId: NET_ID,
    everAdmitted: true,
    joinedAt: 300,
  })
  const engineOffline = createPeerEngine({
    stateFile,
    identity: id,
    relayPool: fakePool(),
    relayHandler: () => undefined,
    relaySecret: () => 'secret',
    serverName: () => 'MacBook-Test',
    udpProbe: null,
    clock: recordingClock(),
    fetchImpl: async () => { throw new Error('ECONNREFUSED') },
  })
  try {
    const res = await engineOffline.leaveNetwork()
    assert.deepEqual(res, { ok: true, gatewaySynced: false })
    assert.equal(readPeerNetwork(stateFile), undefined)
    assert.equal(engineOffline.status().gatewayState, 'unconfigured')
  } finally {
    engineOffline.stop()
  }
})

async function setupCapacity(t, { cap = 8, count = 3, gatewayCap = 16, configSource = 'default' } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-capacity-test-'))
  const stateFile = path.join(home, 'state.json')
  const identity = ensurePeerIdentity(stateFile)
  const peers = Array.from({ length: count }, (_, i) => ({ ...generatePeerIdentity(), name: `peer-${i}`, lanEndpoints: [] }))
  const sockets = new Set()
  let upstream
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"ok":true}')
  })
  server.on('connection', (socket) => { sockets.add(socket); socket.on('error', () => {}) })
  server.on('upgrade', (req, socket) => {
    upstream = socket
    let buf = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      for (;;) {
        const parsed = readClientFrame(buf)
        if (!parsed) break
        buf = parsed.rest
        if (parsed.opcode === 8) { socket.end(Buffer.from([0x88, 0])); return }
        if (parsed.opcode === 9 && parsed.payload.length < 126) {
          socket.write(Buffer.concat([Buffer.from([0x8a, parsed.payload.length]), parsed.payload]))
        }
      }
    })
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    socket.write(wsFrame({
      type: 'welcome',
      status: 'authorized',
      maxPeers: gatewayCap,
      peers: peers.map(({ nodeId, publicKeyHex, name, lanEndpoints }) => ({ nodeId, publicKeyHex, name, lanEndpoints })),
    }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `127.0.0.1:${server.address().port}`
  writePeerNetwork(stateFile, { gatewayWsUrl: `ws://${origin}`, gatewayHttpOrigin: `http://${origin}`, networkId: NET_ID, joinedAt: 1 })
  let localCap = cap
  const pool = createRelayPool({
    stateFile,
    skipPersistedServers: true,
    getMaxServers: () => localCap,
    getMaxServersSource: () => configSource,
    getPeerNetworkCap: () => readPeerNetwork(stateFile)?.maxPeersFromGateway,
    computeOwnFingerprints: () => ({}),
    createClient: () => ({ state: 'online', subscribe: () => () => {}, connect: async () => {}, stop() {} }),
  })
  const mounts = []
  const mountVirtual = pool.mountVirtual
  pool.mountVirtual = function (entry) { mounts.push(entry.entryId); return mountVirtual.call(this, entry) }
  const engine = createPeerEngine({
    stateFile,
    identity,
    relayPool: pool,
    relayHandler: () => undefined,
    relaySecret: () => 'test-only',
    serverName: () => 'test',
    udpProbe: null,
    clock: recordingClock(),
  })
  t.after(async () => {
    engine.stop()
    pool.stop()
    for (const socket of sockets) socket.destroy()
    await new Promise((resolve) => server.close(resolve))
    fs.rmSync(home, { recursive: true, force: true })
  })
  engine.resumeFromState()
  await waitFor(() => engine.status().gatewayState === 'authorized', 'capacity authorized')
  return { engine, pool, peers, mounts, stateFile, send: (value) => upstream.write(wsFrame(value)), setCap: (value) => { localCap = value } }
}

test('welcome capacity > 8 mounts, departure refills, disabling refills, growth/shrink & stop', async (t) => {
  {
    const { engine, pool, stateFile } = await setupCapacity(t, { count: 9, gatewayCap: 16 })
    assert.equal(readPeerNetwork(stateFile).maxPeersFromGateway, 16)
    assert.equal(engine.status().maxPeers, 16)
    assert.equal(pool.maxServers(), 15, 'network member count includes this node')
    assert.equal(pool.entries().length, 9)
  }
  {
    const { engine, pool, peers, send } = await setupCapacity(t, { cap: 1, count: 2, configSource: 'row' })
    assert.equal(pool.entries()[0].entryId, peers[0].nodeId)
    send({ type: 'peer-left', nodeId: peers[0].nodeId })
    await waitFor(() => engine.status().peers.length === 1, 'peer-left applied')
    assert.deepEqual(pool.entries().map((entry) => entry.entryId), [peers[1].nodeId])
  }
  {
    const { engine, pool, peers } = await setupCapacity(t, { cap: 1, count: 3, configSource: 'row' })
    engine.setNodeDisabled(peers[1].nodeId, true)
    engine.setNodeDisabled(peers[0].nodeId, true)
    assert.deepEqual(pool.entries().map((entry) => entry.entryId), [peers[2].nodeId])
  }
  {
    const { engine, pool, setCap } = await setupCapacity(t, { cap: 1, count: 3, configSource: 'row' })
    assert.equal(pool.entries().length, 1)
    setCap(2)
    engine.refreshMounts()
    assert.equal(pool.entries().length, 2)
    setCap(1)
    engine.refreshMounts()
    assert.equal(pool.maxServers(), 1)
    assert.equal(pool.entries().length, 2)
    engine.stop()
    engine.refreshMounts()
    assert.equal(pool.entries().length, 0)
  }
})

test('actual index apply(ctx, row) volatile-update subscription reconciles live maxServers edit', async (t) => {
  const index = await import(INDEX_URL)
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-index-cap-'))
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const sockets = new Set()
  const peers = Array.from({ length: 3 }, (_, i) => ({ ...generatePeerIdentity(), name: `peer-${i}`, lanEndpoints: [] }))
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"ok":true}')
  })
  server.on('connection', (s) => { sockets.add(s); s.on('error', () => {}) })
  server.on('upgrade', (req, socket) => {
    socket.on('error', () => {})
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    socket.write(wsFrame({
      type: 'welcome',
      status: 'authorized',
      maxPeers: 16,
      peers: peers.map(({ nodeId, publicKeyHex, name, lanEndpoints }) => ({ nodeId, publicKeyHex, name, lanEndpoints })),
    }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `127.0.0.1:${server.address().port}`
  const stateFile = path.join(home, 'zen-remote-state.json')
  ensurePeerIdentity(stateFile)
  writePeerNetwork(stateFile, { gatewayWsUrl: `ws://${origin}`, gatewayHttpOrigin: `http://${origin}`, networkId: NET_ID, joinedAt: 1 })

  const listeners = []
  const effects = []
  const ctx = {
    plugin() {},
    provide() { return () => {} },
    on(event, listener) { listeners.push({ event, listener }); return () => {} },
    inject() {},
    effect(fn) { effects.push(fn()) },
    logger: { warn() {} },
  }
  t.after(async () => {
    for (const d of effects) if (typeof d === 'function') d()
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    for (const s of sockets) s.destroy()
    await new Promise((resolve) => server.close(resolve))
    fs.rmSync(home, { recursive: true, force: true })
  })

  let cap = 1
  const row = {
    role: 'peer',
    maxServers: { get: () => cap },
  }
  index.apply(ctx, row)
  const engine = index.getPeerEngine()
  const pool = index.getRelayPool()
  assert.ok(engine && pool, 'peer mode apply mounts engine and pool')
  await waitFor(() => engine.status().gatewayState === 'authorized', 'real index peer engine authorized')
  assert.equal(pool.entries().length, 1)

  const volatileListeners = listeners.filter((l) => l.event === 'loader/volatile-update')
  assert.ok(volatileListeners.length >= 1, 'real index subscribes loader/volatile-update')

  cap = 2
  for (const { listener } of volatileListeners) listener([['maxServers']])
  assert.equal(pool.entries().length, 2, 'production callback reconciles capacity growth')

  cap = 1
  for (const { listener } of volatileListeners) listener([['maxServers']])
  assert.equal(pool.entries().length, 2, 'ordinary shrink retains mounted peers')
})

test('capacity authorization revocation, reconciliation, growth/shrink, mismatch & invalid cap', async (t) => {
  for (const status of ['pending', 'mismatch', 'denied']) {
    const { engine, pool, peers, mounts, send, setCap } = await setupCapacity(t, { cap: 2, count: 3, configSource: 'row' })
    assert.equal(pool.entries().length, 2)
    const initialMounts = [...mounts]
    send(status === 'denied' ? { type: 'denied', reason: 'revoked' } : { type: 'welcome', status, maxPeers: 16, peers })
    const expected = status === 'pending' ? 'pending-approval' : status === 'denied' ? 'revoked' : status
    await waitFor(() => engine.status().gatewayState === expected, `state ${expected}`)
    assert.equal(pool.entries().length, 0)
    assert.equal(engine.status().peers.length, 0)
    assert.deepEqual(mounts, initialMounts)
    setCap(8)
    engine.refreshMounts()
    assert.equal(pool.entries().length, 0)
  }

  {
    const { engine, pool, peers, send } = await setupCapacity(t, { cap: 1, count: 3, configSource: 'row' })
    send({ type: 'welcome', status: 'authorized', maxPeers: 16, peers: peers.slice(1) })
    await waitFor(() => engine.status().peers.length === 2, 'departed freed')
    assert.deepEqual(pool.entries().map((entry) => entry.entryId), [peers[1].nodeId])
  }

  {
    const { engine, pool, peers, send, stateFile } = await setupCapacity(t, { count: 3, gatewayCap: 2 })
    assert.equal(pool.entries().length, 1)
    send({ type: 'welcome', status: 'authorized', maxPeers: 4, peers })
    await waitFor(() => engine.status().maxPeers === 4, 'growth 4')
    assert.equal(pool.entries().length, 3)
    send({ type: 'welcome', status: 'authorized', maxPeers: 2, peers })
    await waitFor(() => engine.status().maxPeers === 2, 'shrink 2')
    assert.equal(pool.maxServers(), 1)
    assert.equal(pool.entries().length, 3)
    send({ type: 'welcome', status: 'authorized', maxPeers: -1, peers: peers.slice(1) })
    await waitFor(() => engine.status().peers.length === 2, 'invalid cap ignored')
    assert.equal(engine.status().maxPeers, 2)
    assert.equal(readPeerNetwork(stateFile).maxPeersFromGateway, 2)
  }

  {
    const { engine, pool, peers, send } = await setupCapacity(t, { cap: 1, count: 2, configSource: 'row' })
    send({ type: 'peer-joined', ...peers[0], publicKeyHex: peers[1].publicKeyHex })
    await waitFor(() => engine.status().peers[0].state === 'identity-mismatch', 'mismatch')
    assert.deepEqual(pool.entries().map((entry) => entry.entryId), [peers[1].nodeId])
  }

  {
    const { pool, engine, stateFile } = await setupCapacity(t, { cap: 4, count: 1, gatewayCap: 1, configSource: 'row' })
    assert.equal(pool.maxServers(), 4)
    assert.equal(pool.entries().length, 1)
    assert.equal(engine.status().maxPeers, null)
    assert.equal(readPeerNetwork(stateFile).maxPeersFromGateway, undefined)
  }
})

test('PC-08b network-updated: rise, shrink+freed slot, min with local cap, idempotent & validation', async (t) => {
  {
    const { engine, pool, send, stateFile } = await setupCapacity(t, { count: 3, gatewayCap: 2 })
    send({ type: 'network-updated', networkId: NET_ID, maxPeers: 4 })
    await waitFor(() => engine.status().maxPeers === 4, 'rise to 4')
    assert.equal(readPeerNetwork(stateFile).maxPeersFromGateway, 4)
    assert.equal(pool.maxServers(), 3)
    assert.equal(pool.entries().length, 3)
  }
  {
    const { engine, pool, peers, send, stateFile } = await setupCapacity(t, { count: 3, gatewayCap: 16 })
    send({ type: 'network-updated', networkId: NET_ID, maxPeers: 2 })
    await waitFor(() => engine.status().maxPeers === 2, 'shrink to 2')
    assert.equal(readPeerNetwork(stateFile).maxPeersFromGateway, 2)
    assert.equal(pool.entries().length, 3)
    engine.setNodeDisabled(peers[0].nodeId, true)
    assert.equal(pool.entries().length, 2)
    engine.setNodeDisabled(peers[0].nodeId, false)
    assert.equal(pool.entries().length, 2)
    send({ type: 'network-updated', networkId: NET_ID, maxPeers: 4 })
    await waitFor(() => pool.entries().length === 3, 'refill at 4')
    assert.equal(pool.entries().some((entry) => entry.entryId === peers[0].nodeId), true)
  }
  {
    const { engine, pool, send, stateFile } = await setupCapacity(t, { cap: 1, count: 3, gatewayCap: 16, configSource: 'row' })
    send({ type: 'network-updated', networkId: NET_ID, maxPeers: 64 })
    await waitFor(() => engine.status().maxPeers === 64, 'gateway 64')
    assert.equal(readPeerNetwork(stateFile).maxPeersFromGateway, 64)
    assert.equal(pool.maxServers(), 1)
    assert.equal(pool.entries().length, 1)
  }
  {
    const { engine, pool, mounts, send, stateFile } = await setupCapacity(t, { count: 2, gatewayCap: 4 })
    const inoBefore = fs.statSync(stateFile).ino
    const diskBefore = fs.readFileSync(stateFile, 'utf8')
    const mountsBefore = mounts.length
    send({ type: 'network-updated', networkId: NET_ID, maxPeers: 4 })
    await sleep(30)
    assert.equal(fs.statSync(stateFile).ino, inoBefore, 'same-value update must not rewrite state file')
    assert.equal(fs.readFileSync(stateFile, 'utf8'), diskBefore)
    assert.equal(mounts.length, mountsBefore)
    send({ type: 'network-updated', networkId: NET_ID, maxPeers: 6 })
    await waitFor(() => engine.status().maxPeers === 6, 'changed maxPeers 6')
    assert.notEqual(fs.statSync(stateFile).ino, inoBefore, 'changed value persists atomically')
    assert.equal(pool.maxServers(), 5)
  }
  {
    const { engine, pool, mounts, send, stateFile } = await setupCapacity(t, { count: 2, gatewayCap: 8 })
    const diskBefore = fs.readFileSync(stateFile, 'utf8')
    const mountsBefore = mounts.length
    for (const message of [
      { type: 'network-updated', networkId: 'ffffffffffffffff', maxPeers: 32 },
      { type: 'network-updated', maxPeers: 9 },
      { type: 'network-updated', networkId: NET_ID },
      { type: 'network-updated', networkId: NET_ID, maxPeers: 1 },
      { type: 'network-updated', networkId: NET_ID, maxPeers: 65 },
      { type: 'network-updated', networkId: NET_ID, maxPeers: 2.5 },
      { type: 'network-updated', networkId: NET_ID, maxPeers: NaN },
      { type: 'network-updated', networkId: NET_ID, maxPeers: '9' },
    ]) {
      send(message)
    }
    await sleep(30)
    assert.equal(engine.status().maxPeers, 8)
    assert.equal(fs.readFileSync(stateFile, 'utf8'), diskBefore)
    assert.equal(mounts.length, mountsBefore)
    assert.equal(pool.entries().length, 2)
    send({ type: 'network-updated', networkId: NET_ID, maxPeers: 3 })
    await waitFor(() => engine.status().maxPeers === 3, 'valid message still lands')
    assert.equal(readPeerNetwork(stateFile).maxPeersFromGateway, 3)
  }
})

function makeGate(realSocket) {
  const pending = new Set()
  let dropAll = false
  let capturingPong = false
  let capturedPongBuf = null
  const clearPending = () => {
    for (const timer of pending) clearTimeout(timer)
    pending.clear()
  }
  const gate = {
    pongDelayMs: PONG_DELAY_MS,
    get dropAll() {
      return dropAll
    },
    set dropAll(value) {
      dropAll = Boolean(value)
      if (dropAll) clearPending()
    },
    dropPongs: false,
    dropFirstPing: true,
    onPing: null,
    onPingDropped: null,
    onPingPong: null,
    send(buf, offset, length, port, host, cb) {
      if (typeof length === 'string') {
        cb = port; host = length; port = offset; offset = 0; length = buf.length
      }
      const isPong = length >= 4 && buf[offset + 3] === PeerFrameType.PONG
      if (dropAll || (isPong && gate.dropPongs)) {
        if (typeof cb === 'function') cb()
        return
      }
      if (isPong && capturingPong && capturedPongBuf === null) {
        capturedPongBuf = Buffer.from(buf.slice(offset, offset + length))
      }
      if (isPong && gate.pongDelayMs > 0) {
        const packet = Buffer.from(buf.slice(offset, offset + length))
        const dstPort = port
        const dstHost = host
        const timer = setTimeout(() => {
          pending.delete(timer)
          if (!dropAll) realSocket.send(packet, 0, packet.length, dstPort, dstHost)
        }, gate.pongDelayMs)
        pending.add(timer)
        if (typeof cb === 'function') cb()
        return
      }
      realSocket.send(buf, offset, length, port, host, cb)
    },
    on(event, listener) {
      if (event !== 'message') return realSocket.on(event, listener)
      return realSocket.on('message', (buf, rinfo) => {
        if (dropAll) return
        const isPing = buf.length >= 4 && buf[3] === PeerFrameType.PING
        if (isPing) {
          if (gate.dropFirstPing) {
            gate.dropFirstPing = false
            gate.onPingDropped?.(buf)
            return
          }
          gate.onPing?.(buf)
        }
        const captureThisPing = isPing && typeof gate.onPingPong === 'function'
        if (captureThisPing) {
          capturingPong = true
          capturedPongBuf = null
        }
        try {
          listener(buf, rinfo)
        } finally {
          if (captureThisPing) {
            const pongBuf = capturedPongBuf
            capturingPong = false
            capturedPongBuf = null
            if (pongBuf) gate.onPingPong?.(buf, pongBuf)
          }
        }
      })
    },
    once: (...args) => realSocket.once(...args),
    removeListener: (...args) => realSocket.removeListener(...args),
    address: () => realSocket.address(),
    unref: () => realSocket.unref(),
    ref: () => realSocket.ref(),
    bind: (...args) => realSocket.bind(...args),
    close() {
      clearPending()
      realSocket.close()
    },
  }
  return gate
}

function makePingSniffer(realSocket, clock, options = {}) {
  const sniff = {
    lastPingAt: -1,
    lastPingBuf: null,
    pings: [],
    shouldDropSend: options.shouldDropSend ?? null,
    send(buf, offset, length, port, host, cb) {
      if (typeof length === 'string') {
        cb = port; host = length; port = offset; offset = 0; length = buf.length
      }
      if (length >= 4 && buf[offset + 3] === PeerFrameType.PING) {
        sniff.lastPingAt = clock.now()
        sniff.lastPingBuf = Buffer.from(buf.slice(offset, offset + length))
        sniff.pings.push({ port, host, at: sniff.lastPingAt })
      }
      if (sniff.shouldDropSend?.(buf, offset, length, port, host)) {
        if (typeof cb === 'function') cb()
        return
      }
      realSocket.send(buf, offset, length, port, host, cb)
    },
    on: (...args) => realSocket.on(...args),
    once: (...args) => realSocket.once(...args),
    removeListener: (...args) => realSocket.removeListener(...args),
    address: () => realSocket.address(),
    unref: () => realSocket.unref(),
    ref: () => realSocket.ref(),
    bind: (...args) => realSocket.bind(...args),
    close: () => realSocket.close(),
  }
  return sniff
}

async function startRttGateway({ peers, rttCap, welcomeExtra }) {
  const server = http.createServer()
  const sockets = []
  server.on('upgrade', (req, socket) => {
    sockets.push(socket)
    socket.on('error', () => {})
    let buf = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      for (;;) {
        const parsed = readClientFrame(buf)
        if (parsed === null) break
        buf = parsed.rest
        if (parsed.opcode === 8) { socket.end(); return }
        if (parsed.opcode === 9) {
          socket.write(Buffer.concat([Buffer.from([0x8a, parsed.payload.length]), parsed.payload]))
          continue
        }
        if (parsed.opcode !== 1) continue
        let msg
        try { msg = JSON.parse(parsed.payload.toString('utf8')) } catch { continue }
        if (msg?.type === 'auth') {
          socket.write(wsFrame({
            type: 'welcome',
            status: 'authorized',
            maxPeers: 8,
            ...(rttCap !== undefined ? { peerDirectMaxRttMs: rttCap } : {}),
            ...(welcomeExtra ?? {}),
            peers: peers(),
          }))
        }
      }
    })
    const accept = createHash('sha1').update(String(req.headers['sec-websocket-key']) + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    const response = `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    socket.write(Buffer.concat([Buffer.from(response), wsFrame({ type: 'challenge', challengeHex: 'a1b2c3d4e5f60718' })]))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    httpPort: port,
    wsUrl: `ws://127.0.0.1:${port}`,
    send: (value) => {
      const frame = wsFrame(value)
      for (const socket of sockets) socket.write(frame)
    },
    dropConnections: () => {
      for (const socket of sockets.splice(0)) socket.destroy()
    },
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

async function buildRttPair(tOrCleanup, { cap, rttCap, engineOptions, welcomeExtra }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-rtt-cap-'))
  const clock = manualClock()
  const logs = []
  const capRef = { value: cap }
  const stateFileA = path.join(home, 'a-state.json')
  const socketA = await openUdp()
  const socketB = await openUdp()
  const gateB = makeGate(socketB)
  const portB = socketB.address().port
  const sniffA = makePingSniffer(socketA, clock, {
    shouldDropSend: (_buf, _offset, _length, port) => gateB.dropAll && port === portB,
  })
  let targetPongBuf = null
  let targetPongArrived = false
  let pongWaiter = null
  const identityA = ensurePeerIdentity(stateFileA)
  const identityB = generatePeerIdentity()
  const gateway = await startRttGateway({
    rttCap,
    welcomeExtra,
    peers: () => [{
      nodeId: identityB.nodeId,
      publicKeyHex: identityB.publicKeyHex,
      name: 'peer-B',
      lanEndpoints: [endpointOf(socketB)],
    }],
  })
  const reconnectCalls = []
  const engine = createPeerEngine({
    stateFile: stateFileA,
    identity: identityA,
    relayPool: {
      maxServers: () => 8,
      mountVirtual: (input) => ({ entryId: input.entryId, serverId: input.serverId, serverName: input.serverName, displayName: input.serverName }),
      unmountVirtual: () => true,
      updateVirtualName: () => true,
      reconnect: (id) => { reconnectCalls.push(id); return Promise.resolve(true) },
    },
    relayHandler: () => undefined,
    relaySecret: () => 'test',
    serverName: () => 'node-A',
    udpSocket: sniffA,
    udpProbe: null,
    clock,
    log: (line) => logs.push(line),
    directMaxRttMs: () => capRef.value,
    punch: {
      keepAliveMs: KEEPALIVE_MS,
      keepAliveLostFrames: 3,
      reprobeInitialDelaysMs: [5_000, 15_000],
      reprobeIntervalMs: 800,
      fastConfirmDelayMs: 0,
    },
    ...(engineOptions ?? {}),
  })
  const mgrB = new PeerPunchManager({
    networkId: NET_ID,
    identity: identityB,
    socket: gateB,
    clock,
    keepAliveMs: KEEPALIVE_MS,
    keepAliveLostFrames: 3,
    reprobeInitialDelaysMs: [5_000, 15_000],
    reprobeIntervalMs: 800,
  })
  await mgrB.ready()
  writePeerNetwork(stateFileA, {
    gatewayWsUrl: gateway.wsUrl,
    gatewayHttpOrigin: `http://127.0.0.1:${gateway.httpPort}`,
    networkId: NET_ID,
    joinedAt: 1,
  })
  if (typeof tOrCleanup?.rmTempDir === 'function') {
    tOrCleanup.rmTempDir(home)
    tOrCleanup.add(async () => {
      const closingB = waitClose(socketB)
      const closingA = waitClose(socketA)
      mgrB.close()
      engine.stop()
      await closingB
      await closingA
      await gateway.close()
    })
  } else {
    tOrCleanup.after(async () => {
      const closingB = waitClose(socketB)
      const closingA = waitClose(socketA)
      mgrB.close()
      engine.stop()
      await closingB
      await closingA
      await gateway.close()
      fs.rmSync(home, { recursive: true, force: true })
    })
  }
  engine.resumeFromState()
  // Register after engine.resumeFromState() so PeerPunchManager handles each
  // PONG (updating onRttSample and engine state) before sample() wakes up.
  socketA.on('message', (buf) => {
    if (
      targetPongBuf !== null &&
      buf.length >= 4 &&
      buf[3] === PeerFrameType.PONG &&
      buf.equals(targetPongBuf)
    ) {
      targetPongArrived = true
      const w = pongWaiter
      if (w) { pongWaiter = null; w() }
    }
  })
  mgrB.beginPunch({ peerNodeId: identityA.nodeId, peerPublicKeyHex: identityA.publicKeyHex, lanEndpoints: [] })

  const peerOf = () => engine.status().peers.find((peer) => peer.nodeId === identityB.nodeId)
  const waitReady = async () => {
    await waitFor(() => logs.some((line) => line.includes('direct ready')), 'A direct ready log')
  }
  const waitLost = async () => {
    await waitFor(() => peerOf()?.path === 'relay', 'A onDirectLost applied')
  }

  // Event-gated sample(): advanceUntil stops at the exact PING tick with 0ms overshoot,
  // then pairs the exact PING bytes sent by A with the synchronous PONG bytes emitted by B.
  const sample = async (rtt) => {
    assert.ok(rtt < KEEPALIVE_MS, 'scripted rtt must stay under one keepalive interval')
    if (mgrB.peerState(identityA.nodeId)?.state === 'punching') {
      await waitFor(() => mgrB.peerState(identityA.nodeId)?.state === 'direct', 'B direct ready', 500)
    }
    for (let attempt = 0; attempt < 4; attempt++) {
      const before = sniffA.lastPingAt
      clock.advanceUntil(() => sniffA.lastPingAt !== before, KEEPALIVE_MS * 2)
      assert.ok(sniffA.lastPingAt !== before, 'keepalive ping sent')
      const expectedPingBuf = sniffA.lastPingBuf
      assert.ok(Buffer.isBuffer(expectedPingBuf), 'keepalive ping bytes captured')

      let pingSeen = false
      let pingDropped = false
      targetPongBuf = null
      targetPongArrived = false
      pongWaiter = null

      gateB.onPingDropped = (pingBuf) => {
        if (pingBuf.equals(expectedPingBuf)) pingDropped = true
      }
      gateB.onPingPong = (pingBuf, pongBuf) => {
        if (!pingBuf.equals(expectedPingBuf)) return
        targetPongBuf = pongBuf
        pingSeen = true
      }
      try {
        await waitFor(() => pingSeen || pingDropped, 'B receives PING', 500)
      } finally {
        gateB.onPingDropped = null
        gateB.onPingPong = null
      }
      if (pingDropped) {
        targetPongBuf = null
        targetPongArrived = false
        continue
      }
      const delta = sniffA.lastPingAt + rtt - clock.now()
      if (delta > 0) clock.advance(delta)
      if (!targetPongArrived) {
        await new Promise((resolve, reject) => {
          const tmr = setTimeout(() => { pongWaiter = null; reject(new Error('pong timeout')) }, 500)
          pongWaiter = () => { clearTimeout(tmr); resolve() }
        }).catch(() => {})
      }
      const matched = targetPongArrived
      targetPongBuf = null
      targetPongArrived = false
      pongWaiter = null
      if (matched) return
    }
    assert.fail('the delayed PONG after 4 keepalive ticks')
  }

  const drain = async (ms, step = 1000) => {
    for (let left = ms; left > 0; left -= step) {
      clock.advance(Math.min(step, left))
      await sleep(2)
    }
  }

  return { engine, mgrB, gateB, gateway, clock, logs, capRef, peerOf, waitReady, waitLost, sample, drain, identityB, identityA, socketA, sniffA, socketB, stateFileA, reconnectCalls }
}

test('RTT cap: cap 0 promotes immediately; cap > 0 enforces 2-sample promotion streak and reset', async (t) => {
  {
    const env = await buildRttPair(t, { cap: 0 })
    await env.waitReady()
    assert.equal(env.peerOf().path, 'lan')
    await env.sample(40)
    const after = env.peerOf()
    assert.equal(after.path, 'lan')
    assert.equal(after.directRttMs, 40)
    assert.equal(after.directDemoted, false)
  }
  {
    const env = await buildRttPair(t, { cap: 300 })
    await env.waitReady()
    assert.equal(env.peerOf().path, 'relay')
    await env.sample(100)
    assert.equal(env.peerOf().path, 'relay', 'one sample does not promote')
    await env.sample(250) // between cap*0.7 (210) and cap (300) resets streak
    assert.equal(env.peerOf().path, 'relay')
    assert.equal(env.peerOf().directDemoted, false)
    await env.sample(100)
    assert.equal(env.peerOf().path, 'relay')
    await env.sample(100)
    const peer = env.peerOf()
    assert.equal(peer.path, 'lan')
    assert.equal(typeof peer.rttMs, 'number')
  }
})

test('RTT cap: single spike vs sustained highs demotion, recovery streak & live cap 0 flip', async (t) => {
  {
    const env = await buildRttPair(t, { cap: 300 })
    await env.waitReady()
    await env.sample(50)
    await env.sample(50)
    assert.equal(env.peerOf().path, 'lan')
    await env.sample(2000) // EWMA 50*0.7 + 2000*0.3 = 635, pre-update baseline 50 <= 300 -> no demotion
    assert.equal(env.peerOf().path, 'lan')
    assert.equal(env.peerOf().directDemoted, false)
    assert.equal(env.peerOf().directRttMs, 635)
    await env.sample(2000) // sustained high -> demotes
    const demoted = env.peerOf()
    assert.equal(demoted.path, 'relay')
    assert.equal(demoted.directDemoted, true)
    assert.equal(demoted.directDemoteReason, 'rtt-cap')
    assert.equal(demoted.rttMs, null)
  }
  {
    const env = await buildRttPair(t, { cap: 300 })
    await env.waitReady()
    await env.sample(3000)
    assert.equal(env.peerOf().path, 'relay')
    assert.equal(env.peerOf().directDemoted, true)
    assert.equal(env.peerOf().directDemoteReason, 'rtt-cap')
    assert.ok(env.logs.some((line) => /direct .+ rtt 3000ms over cap 300ms/.test(line)))
    await env.sample(100)
    await env.sample(900) // breaks recovery streak
    await env.sample(100)
    assert.equal(env.peerOf().path, 'relay')
    await env.sample(100)
    assert.equal(env.peerOf().path, 'lan')
    assert.equal(env.peerOf().directDemoted, false)
  }
  {
    const env = await buildRttPair(t, { cap: 300 })
    await env.waitReady()
    await env.sample(3000)
    assert.equal(env.peerOf().path, 'relay')
    env.capRef.value = 0
    await env.sample(900)
    assert.equal(env.peerOf().path, 'lan')
    assert.equal(env.peerOf().directDemoted, false)
  }
})

test('RTT cap is gateway-owned: welcome wins, network-updated applies live, invalid ignored, resume seeds', async (t) => {
  const cleanup = createCleanupStack(t)
  {
    const env = await buildRttPair(cleanup, { cap: 0, rttCap: 100 })
    await env.waitReady()
    assert.equal(env.engine.status().directCapMs, 100)
    assert.equal(env.engine.status().directCapSource, 'gateway')
    await waitFor(() => readPeerNetwork(env.stateFileA)?.peerDirectMaxRttMsFromGateway === 100, 'cap persisted')
    await env.sample(50)
    assert.equal(env.peerOf().path, 'relay')
    await env.sample(50)
    assert.equal(env.peerOf().path, 'lan')

    const engine2 = createPeerEngine({
      stateFile: env.stateFileA,
      identity: env.identityA,
      relayPool: { maxServers: () => 8, mountVirtual: (i) => ({ entryId: i.entryId, serverId: i.serverId, serverName: i.serverName }), unmountVirtual: () => true, updateVirtualName: () => true },
      relayHandler: () => undefined,
      relaySecret: () => 'test',
      serverName: () => 'node-A',
      udpProbe: null,
      clock: env.clock,
      log: () => {},
      directMaxRttMs: () => 0,
      punch: { keepAliveMs: KEEPALIVE_MS, keepAliveLostFrames: 3, reprobeIntervalMs: 800 },
    })
    cleanup.add(() => engine2.stop())
    assert.equal(engine2.status().directCapMs, 0)
    engine2.resumeFromState()
    assert.equal(engine2.status().directCapMs, 100)
    assert.equal(engine2.status().directCapSource, 'gateway')
  }
  {
    const env = await buildRttPair(t, { cap: undefined })
    await env.waitReady()
    assert.equal(env.engine.status().directCapMs, 300)
    assert.equal(env.engine.status().directCapSource, 'default')
  }
  {
    const env = await buildRttPair(t, { cap: 300 })
    await env.waitReady()
    await env.sample(250)
    assert.equal(env.peerOf().path, 'relay')
    env.gateway.send({ type: 'network-updated', networkId: NET_ID, maxPeers: 8, peerDirectMaxRttMs: 400 })
    await waitFor(() => readPeerNetwork(env.stateFileA)?.peerDirectMaxRttMsFromGateway === 400, 'live cap persisted')
    assert.equal(env.engine.status().directCapMs, 400)
    await env.sample(250)
    assert.equal(env.peerOf().path, 'relay')
    await env.sample(250)
    assert.equal(env.peerOf().path, 'lan')

    env.gateway.send({ type: 'network-updated', networkId: NET_ID, maxPeers: 12, peerDirectMaxRttMs: -5 })
    await waitFor(() => env.engine.status().maxPeers === 12, 'maxPeers updated')
    assert.equal(env.engine.status().directCapMs, 400)
  }
})

test('RTT cap: two unanswered PINGs demote; loss wipes flag and re-gates re-established session', async (t) => {
  const env = await buildRttPair(t, { cap: 300 })
  await env.waitReady()
  await env.sample(50)
  await env.sample(50)
  assert.equal(env.peerOf().path, 'lan')

  const dropStart = env.clock.now()
  env.gateB.pongDelayMs = 0
  env.gateB.dropPongs = true
  await env.drain(11000)
  assert.equal(env.peerOf().path, 'relay')
  assert.equal(env.peerOf().directDemoted, true)
  // A healthy-RTT path that stops answering is a lost path, not "over the cap".
  assert.equal(env.peerOf().directDemoteReason, 'path-lost')
  assert.equal(env.peerOf().directRttMs, 50)
  assert.ok(env.logs.some((line) => /direct .+ keepalive unanswered ×2 — relaying/.test(line)))

  env.gateB.dropPongs = false
  env.gateB.dropAll = true
  await env.drain(14000)
  await env.waitLost()
  assert.equal(env.peerOf().path, 'relay')
  assert.equal(env.peerOf().directDemoted, false)
  assert.equal(env.peerOf().directDemoteReason, null)

  env.gateB.dropAll = false
  env.gateB.pongDelayMs = PONG_DELAY_MS
  env.gateB.dropFirstPing = true
  env.logs.length = 0
  env.clock.advance(5000)
  await env.waitReady()
  assert.equal(env.peerOf().path, 'relay')
  // Single outage deduplicates armRelayHold: 30s hold starts at demoteDirect (~dropStart + 2 * KEEPALIVE_MS).
  while (env.clock.now() + KEEPALIVE_MS + 100 < dropStart + 2 * KEEPALIVE_MS + 29_000) {
    await env.sample(150)
    assert.equal(env.peerOf().path, 'relay')
  }
  while (env.clock.now() < dropStart + 2 * KEEPALIVE_MS + 32_000) {
    await env.sample(150)
  }
  if (env.peerOf().path !== 'lan') await env.sample(150)
  if (env.peerOf().path !== 'lan') await env.sample(150)
  assert.equal(env.peerOf().path, 'lan')
  assert.equal(env.peerOf().directRttMs, 150)
})

test('re-anchoring: changed endpoints re-anchor, unchanged/additive STUN preserve direct, WS reconnect clears reflexive', async (t) => {
  const cleanup = createCleanupStack(t)
  {
    const env = await buildRttPair(cleanup, { cap: 300 })
    await env.waitReady()
    await env.sample(50)
    await env.sample(50)
    assert.equal(env.peerOf().path, 'lan')

    let oldEpFrames = 0
    env.socketB.on('message', () => { oldEpFrames += 1 })
    env.logs.length = 0
    env.gateway.send({
      type: 'punch-coordinate',
      peerNodeId: env.identityB.nodeId,
      publicKeyHex: env.identityB.publicKeyHex,
      lanEndpoints: ['127.0.0.1:1'],
      reflexiveEndpoint: null,
    })
    await waitFor(() => env.logs.some((line) => line.includes('re-anchored')), 're-anchored log')
    assert.equal(env.peerOf().path, 'relay')
    assert.equal(env.peerOf().directRttMs, null)
    env.clock.advance(1200)
    await waitFor(() => env.logs.some((line) => /punch fallback .+ \(window expired\)/.test(line)), 'window expired fallback')

    const socketB2 = await openUdp()
    const mgrB2 = new PeerPunchManager({
      networkId: NET_ID, identity: env.identityB, socket: makeGate(socketB2), clock: env.clock,
      keepAliveMs: KEEPALIVE_MS, keepAliveLostFrames: 3, reprobeIntervalMs: 800,
    })
    await mgrB2.ready()
    cleanup.add(async () => { const c = waitClose(socketB2); mgrB2.close(); await c })
    mgrB2.beginPunch({ peerNodeId: env.identityA.nodeId, peerPublicKeyHex: env.identityA.publicKeyHex, lanEndpoints: [] })
    env.gateway.send({
      type: 'punch-coordinate',
      peerNodeId: env.identityB.nodeId,
      publicKeyHex: env.identityB.publicKeyHex,
      lanEndpoints: [endpointOf(socketB2)],
      reflexiveEndpoint: null,
    })
    await env.waitReady()
    const framesAfterReady = oldEpFrames
    env.clock.advance(6000)
    await sleep(30)
    assert.equal(oldEpFrames, framesAfterReady)
  }

  {
    const env = await buildRttPair(t, { cap: 0 })
    await env.waitReady()
    assert.equal(env.peerOf().path, 'lan')
    env.logs.length = 0
    env.gateway.send({
      type: 'punch-coordinate',
      peerNodeId: env.identityB.nodeId,
      publicKeyHex: env.identityB.publicKeyHex,
      lanEndpoints: [endpointOf(env.socketB)],
      reflexiveEndpoint: '203.0.113.5:4000',
    })
    await sleep(40)
    assert.equal(env.peerOf().path, 'lan')
    assert.equal(env.logs.some((line) => line.includes('re-anchored')), false)

    env.logs.length = 0
    env.reconnectCalls.length = 0
    env.gateB.dropAll = true
    env.gateway.dropConnections()
    await waitFor(() => env.engine.status().gatewayState === 'offline', 'ws offline')
    env.clock.advance(1100)
    await waitFor(() => env.engine.status().gatewayState === 'authorized', 'ws reconnected')
    assert.ok(env.logs.some((l) => l.includes('re-anchored')))
    const bpLog = env.logs.filter((l) => l.includes(`beginPunch(${env.identityB.nodeId})`)).at(-1)
    assert.match(bpLog, /candidates=1 /, 'stale reflexiveEndpoint cleared on explicit null')
    env.gateB.dropAll = false
    env.clock.advance(5000)
    await waitFor(() => env.peerOf().path === 'lan', 'direct recovers')
    assert.ok(env.reconnectCalls.includes(env.identityB.nodeId))
  }
})

test('T3: pure UDP rebind preserves MuxSession while connSeq/WS reconnect reset it; networkId switch isolates state', async (t) => {
  let currentPeerConnSeq = 10
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-t3-seq-'))
  const clock = manualClock()
  const logs = []
  const stateFileA = path.join(home, 'a-state.json')
  const socketA = await openUdp()
  const identityA = ensurePeerIdentity(stateFileA)
  const socketB = await openUdp()
  const identityB = generatePeerIdentity()
  const sockets = []
  const server = http.createServer()
  server.on('upgrade', (req, socket) => {
    sockets.push(socket)
    socket.on('error', () => {})
    let buf = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      for (;;) {
        const parsed = readClientFrame(buf)
        if (!parsed) break
        buf = parsed.rest
        if (parsed.opcode === 8) { socket.end(); return }
        if (parsed.opcode === 9) { socket.write(Buffer.concat([Buffer.from([0x8a, parsed.payload.length]), parsed.payload])); continue }
        if (parsed.opcode !== 1) continue
        let msg
        try { msg = JSON.parse(parsed.payload.toString('utf8')) } catch { continue }
        if (msg?.type === 'auth') {
          socket.write(wsFrame({
            type: 'welcome', status: 'authorized', connSeq: 1, maxPeers: 8,
            peers: [{ nodeId: identityB.nodeId, publicKeyHex: identityB.publicKeyHex, name: 'peer-B', lanEndpoints: [endpointOf(socketB)], reflexiveEndpoint: null, connSeq: currentPeerConnSeq }],
          }))
        }
      }
    })
    const accept = createHash('sha1').update(String(req.headers['sec-websocket-key']) + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write(Buffer.concat([Buffer.from(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`), wsFrame({ type: 'challenge', challengeHex: 'a1b2c3d4e5f60718' })]))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  let mountedFetch = null
  const engine = createPeerEngine({
    stateFile: stateFileA, identity: identityA,
    relayPool: {
      maxServers: () => 8,
      mountVirtual: (input) => { mountedFetch = input.fetchImpl; return { entryId: input.entryId, serverId: input.serverId, serverName: input.serverName, displayName: input.serverName } },
      unmountVirtual: () => true, updateVirtualName: () => true, reconnect: () => Promise.resolve(true),
    },
    relayHandler: () => undefined, relaySecret: () => 'test', serverName: () => 'node-A',
    udpSocket: socketA, udpProbe: null, clock, log: (line) => logs.push(line), directMaxRttMs: () => 0,
    punch: { keepAliveMs: KEEPALIVE_MS, keepAliveLostFrames: 3, reprobeIntervalMs: 800 },
  })
  const mgrB = new PeerPunchManager({ networkId: NET_ID, identity: identityB, socket: socketB, clock, keepAliveMs: KEEPALIVE_MS, keepAliveLostFrames: 3, reprobeIntervalMs: 800 })
  await mgrB.ready()
  writePeerNetwork(stateFileA, { gatewayWsUrl: `ws://127.0.0.1:${port}`, gatewayHttpOrigin: `http://127.0.0.1:${port}`, networkId: NET_ID, joinedAt: 1 })
  const cleanup = createCleanupStack(t)
  cleanup.rmTempDir(home)
  cleanup.add(async () => {
    mgrB.close(); engine.stop()
    for (const s of sockets) s.destroy()
    await new Promise((resolve) => server.close(resolve))
  })
  mgrB.beginPunch({ peerNodeId: identityA.nodeId, peerPublicKeyHex: identityA.publicKeyHex, lanEndpoints: [] })
  engine.resumeFromState()
  await waitFor(() => logs.some((l) => l.includes('direct ready')), 'initial direct ready')

  let hangingSettled = false
  const hangingFetch = mountedFetch('http://peer/hang')
  hangingFetch.then(() => { hangingSettled = true }, () => { hangingSettled = true })
  await sleep(10)

  for (const s of sockets) if (!s.destroyed) s.write(wsFrame({ type: 'punch-coordinate', peerNodeId: identityB.nodeId, publicKeyHex: identityB.publicKeyHex, lanEndpoints: ['127.0.0.1:19999'], reflexiveEndpoint: null, connSeq: 10 }))
  await waitFor(() => logs.some((l) => l.includes('re-anchored') && l.includes('endpoints changed')), 'pure UDP rebind')
  assert.equal(hangingSettled, false)

  currentPeerConnSeq = 11
  for (const s of sockets) if (!s.destroyed) s.write(wsFrame({ type: 'punch-coordinate', peerNodeId: identityB.nodeId, publicKeyHex: identityB.publicKeyHex, lanEndpoints: [endpointOf(socketB)], reflexiveEndpoint: null, connSeq: 11 }))
  await assert.rejects(hangingFetch, /peer session reset/)

  const hangingFetchAfterWs = mountedFetch('http://peer/hang-ws')
  hangingFetchAfterWs.catch(() => {})
  await sleep(10)
  for (const s of sockets) s.destroy()
  await waitFor(() => engine.status().gatewayState === 'offline', 'ws offline')
  clock.advance(1100)
  await waitFor(() => engine.status().gatewayState === 'authorized', 'ws reconnected')
  await assert.rejects(hangingFetchAfterWs, /peer session reset/)

  const otherHome = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-t3-netiso-'))
  cleanup.rmTempDir(otherHome)
  const otherState = path.join(otherHome, 'state.json')
  const otherPool = createRelayPool({ stateFile: otherState, skipPersistedServers: true, computeOwnFingerprints: () => ({}), createClient: () => ({ state: 'online', subscribe: () => () => {}, connect: async () => {}, stop() {} }) })
  const isoEngine = createPeerEngine({ stateFile: otherState, identity: ensurePeerIdentity(otherState), relayPool: otherPool, relayHandler: () => undefined, relaySecret: () => 'test', serverName: () => 'iso', udpProbe: null })
  cleanup.add(() => { isoEngine.stop(); otherPool.stop() })
  writePeerNetwork(otherState, { gatewayWsUrl: 'ws://127.0.0.1:1', gatewayHttpOrigin: 'http://127.0.0.1:1', networkId: '1111111111111111', joinedAt: 1, disabledNodes: ['deadbeef'], maxPeersFromGateway: 12, peerDirectMaxRttMsFromGateway: 80 })
  assert.deepEqual(await isoEngine.joinNetwork('zr-net://127.0.0.1:1/2222222222222222#secret'), { ok: true })
  const afterOther = readPeerNetwork(otherState)
  assert.equal(afterOther.disabledNodes, undefined)
  assert.equal(afterOther.maxPeersFromGateway, undefined)
  assert.equal(afterOther.peerDirectMaxRttMsFromGateway, undefined)
  assert.equal(isoEngine.status().directCapMs, 300)
})

async function startFakeWsGateway({ challenge = false, onAuth } = {}) {
  const sockets = []
  const clientMessages = []
  let welcome = null
  let upgrades = 0
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, data: { removed: true } }))
  })
  server.on('upgrade', (req, socket) => {
    upgrades += 1
    sockets.push(socket)
    socket.on('error', () => {})
    let buf = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      for (;;) {
        const parsed = readClientFrame(buf)
        if (!parsed) break
        buf = parsed.rest
        if (parsed.opcode === 8) { socket.end(Buffer.from([0x88, 0])); return }
        if (parsed.opcode === 1) {
          try {
            const message = JSON.parse(parsed.payload.toString('utf8'))
            clientMessages.push(message)
            if (challenge && message?.type === 'auth') {
              onAuth?.(message)
              if (welcome !== null && !socket.destroyed) socket.write(wsFrame(welcome))
            }
          } catch {}
        }
        if (parsed.opcode === 9 && parsed.payload.length < 126) {
          socket.write(Buffer.concat([Buffer.from([0x8a, parsed.payload.length]), parsed.payload]))
        }
      }
    })
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    if (challenge) {
      socket.write(wsFrame({ type: 'challenge', challengeHex: randomHex(16), peerReconnectVersion: 1 }))
    } else if (welcome !== null) {
      socket.write(wsFrame(welcome))
    }
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve() })
  })
  return {
    port: server.address().port,
    clientMessages,
    set welcome(value) { welcome = value },
    upgradeCount: () => upgrades,
    send(msg) { const s = sockets.at(-1); if (s && !s.destroyed) s.write(wsFrame(msg)) },
    dropCurrentConnection() { sockets.at(-1)?.destroy() },
    resendWelcome() { const s = sockets.at(-1); if (s && welcome !== null) s.write(wsFrame(welcome)) },
    close: async () => { for (const s of sockets.splice(0)) s.destroy(); await new Promise((resolve) => server.close(resolve)) },
  }
}

async function startProbeListener() {
  const packets = []
  const sock = dgram.createSocket('udp4')
  sock.on('message', (buf, rinfo) => {
    let parsed = null
    try { parsed = JSON.parse(buf.toString('utf8')) } catch { /* ignore */ }
    packets.push({ parsed, rinfo })
  })
  await new Promise((resolve, reject) => {
    sock.once('error', reject)
    sock.bind(0, '127.0.0.1', () => { sock.removeAllListeners('error'); resolve() })
  })
  const replyNonce = (nonce, reflexivePort = 40000) => {
    const hit = packets.find((p) => p.parsed?.type === 'stun-probe' && p.parsed.nonce === nonce)
    if (!hit) return false
    sock.send(Buffer.from(JSON.stringify({ type: 'stun-reply', nonce, reflexiveIp: '127.0.0.1', reflexivePort, serverPortRole: 'primary' })), hit.rinfo.port, hit.rinfo.address, () => {})
    return true
  }
  return { port: sock.address().port, packets, replyNonce, close: () => new Promise((resolve) => sock.close(resolve)) }
}

async function startBareNode(tOrCleanup, gateway, { udpProbe, edgeRelayOrigin, networkInterfaces, relayPool, clock, pathReportMs, stunKeepFreshMs, stunProbeTimeoutMs, punch } = {}) {
  const cleanup = typeof tOrCleanup?.rmTempDir === 'function' ? tOrCleanup : createCleanupStack(tOrCleanup)
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-bare-node-'))
  cleanup.rmTempDir(home)
  const stateFile = path.join(home, 'zen-remote-state.json')
  const identity = ensurePeerIdentity(stateFile)
  const networkId = randomHex(8)
  writePeerNetwork(stateFile, {
    gatewayWsUrl: `ws://127.0.0.1:${gateway.port}`,
    gatewayHttpOrigin: `http://127.0.0.1:${gateway.port}`,
    networkId,
    joinedAt: 1,
  })
  const logs = []
  const engine = createPeerEngine({
    stateFile,
    identity,
    relayPool: relayPool ?? { maxServers: () => 8 },
    relayHandler: () => undefined,
    relaySecret: () => 'test',
    serverName: () => 'bare',
    stunProbeTimeoutMs: stunProbeTimeoutMs ?? 120,
    wsReconnectBaseMs: 40,
    ...(udpProbe === undefined ? {} : { udpProbe }),
    ...(edgeRelayOrigin === undefined ? {} : { edgeRelayOrigin }),
    ...(networkInterfaces === undefined ? {} : { networkInterfaces }),
    ...(clock === undefined ? {} : { clock }),
    ...(pathReportMs === undefined ? {} : { pathReportMs }),
    ...(stunKeepFreshMs === undefined ? {} : { stunKeepFreshMs }),
    ...(punch === undefined ? {} : { punch }),
    log: (line) => logs.push(line),
  })
  cleanup.add(() => engine.stop())
  engine.resumeFromState()
  return { engine, logs, networkId, stateFile }
}

const authorizedWelcome = (extra = {}) => ({ type: 'welcome', status: 'authorized', maxPeers: 8, peers: [], ...extra })

test('PC-01b: missing/malformed welcome stun degrades to unknown; explicit udpProbe null/object overrides work', async (t) => {
  const cleanup = createCleanupStack(t)
  const gateway = await startFakeWsGateway()
  const listener = await startProbeListener()
  cleanup.add(async () => { await listener.close(); await gateway.close() })

  gateway.welcome = authorizedWelcome()
  const n1 = await startBareNode(cleanup, gateway)
  await waitFor(() => n1.engine.status().gatewayState === 'authorized', 'n1 auth')
  await waitFor(() => n1.engine.status().natType === 'unknown', 'n1 unknown')
  await sleep(30)
  assert.equal(listener.packets.length, 0)
  assert.ok(n1.logs.some((l) => /stun/i.test(l)))
  n1.engine.stop()

  for (const bad of ['x', 42, [], {}, { primaryPort: 0 }, { primaryPort: 70000 }, { primaryPort: 8080.5 }, { primaryPort: '8080' }, { primaryPort: 8080, altPort: 0 }, { primaryPort: 8080, altPort: 'x' }]) {
    gateway.welcome = authorizedWelcome({ stun: bad })
    const nb = await startBareNode(cleanup, gateway)
    await waitFor(() => nb.engine.status().natType === 'unknown', `bad stun ${JSON.stringify(bad)}`)
    nb.engine.stop()
  }
  assert.equal(listener.packets.length, 0)

  gateway.welcome = authorizedWelcome({ stun: { primaryPort: listener.port, altPort: null } })
  const nNull = await startBareNode(cleanup, gateway, { udpProbe: null })
  await waitFor(() => nNull.engine.status().gatewayState === 'authorized', 'nNull auth')
  await sleep(30)
  assert.equal(listener.packets.length, 0)
  assert.equal(nNull.engine.status().natType, null)
  nNull.engine.stop()

  const welcomeListener = await startProbeListener()
  cleanup.add(() => welcomeListener.close())
  gateway.welcome = authorizedWelcome({ stun: { primaryPort: welcomeListener.port, altPort: null } })
  const nOverride = await startBareNode(cleanup, gateway, { udpProbe: { primaryPort: listener.port, altPort: 0 } })
  await waitFor(() => listener.packets.length >= 1, 'explicit udpProbe receives packet')
  await sleep(30)
  assert.equal(welcomeListener.packets.length, 0)
  assert.equal(listener.packets[0].parsed.type, 'stun-probe')
  assert.equal(listener.packets[0].parsed.networkId, nOverride.networkId)
})

test('PC-01b/fix1: STUN follows WS connection generation, deduplicates resend, drops stale replies & honors leave/stop/rejoin', async (t) => {
  const cleanup = createCleanupStack(t)
  const gateway = await startFakeWsGateway()
  const listener1 = await startProbeListener()
  const listener2 = await startProbeListener()
  cleanup.add(async () => { await listener2.close(); await listener1.close(); await gateway.close() })

  gateway.welcome = authorizedWelcome({ stun: { primaryPort: listener1.port, altPort: listener2.port } })
  const node = await startBareNode(cleanup, gateway)
  await waitFor(() => listener1.packets.length >= 1 && listener2.packets.length >= 1, 'initial probe')
  const staleNonce1 = listener1.packets[0].parsed.nonce
  const staleNonce2 = listener2.packets[0].parsed.nonce

  gateway.welcome = authorizedWelcome({ stun: { primaryPort: listener2.port, altPort: null } })
  gateway.dropCurrentConnection()
  await waitFor(() => node.engine.status().gatewayState === 'offline', 'offline observed')
  await waitFor(() => node.engine.status().gatewayState === 'authorized', 're-authorized')
  assert.equal(gateway.upgradeCount(), 2)
  await waitFor(() => listener2.packets.length >= 2, 're-probed on new port')

  gateway.resendWelcome()
  await sleep(40)
  assert.equal(listener2.packets.length, 2, 'duplicate welcome on same WS does not re-probe')

  await waitFor(() => node.engine.status().natType === 'unknown', 'fresh probe times out at 120ms')
  listener1.replyNonce(staleNonce1, 43000)
  listener2.replyNonce(staleNonce2, 44000)
  await sleep(40)
  assert.equal(node.engine.status().natType, 'unknown', 'stale probe reply ignored')

  const newNet = randomHex(8)
  gateway.welcome = authorizedWelcome({ stun: { primaryPort: listener1.port, altPort: listener2.port } })
  await node.engine.joinNetwork(`zr-net+insecure://127.0.0.1:${gateway.port}/${newNet}#legacy-key`)
  await waitFor(() => node.engine.status().gatewayState === 'authorized', 'joined new network')
  await waitFor(() => listener1.packets.some((p) => p.parsed.nonce !== staleNonce1), 'fresh probe after rejoin')
  await node.engine.leaveNetwork()
  assert.equal(node.engine.status().natType, null)
  await sleep(160) // past 120ms stunProbeTimeoutMs
  assert.equal(node.engine.status().natType, null, 'late leave result does not land')
})

test('nat-updated control message sets natType and reprobePunch re-triggers STUN probe', async (t) => {
  const cleanup = createCleanupStack(t)
  const gateway = await startFakeWsGateway()
  const listener = await startProbeListener()
  cleanup.add(async () => { await listener.close(); await gateway.close() })

  gateway.welcome = authorizedWelcome({ stun: { primaryPort: listener.port, altPort: null } })
  const node = await startBareNode(cleanup, gateway)
  await waitFor(() => listener.packets.length >= 1, 'initial STUN packet sent')
  await waitFor(() => node.engine.status().natType === 'unknown', 'initial unknown after timeout')

  gateway.send({ type: 'nat-updated', natType: 'cone', reflexiveEndpoint: '203.0.113.9:43210' })
  await waitFor(() => node.engine.status().natType === 'cone', 'nat-updated applied')

  const beforeReprobe = listener.packets.length
  node.engine.reprobePunch()
  await waitFor(() => listener.packets.length > beforeReprobe, 'reprobePunch sends fresh STUN probe')
  await sleep(150) // wait past 120ms timeout without reply
  assert.equal(node.engine.status().natType, 'cone', 'timeout does not clobber verified natType')
})

test('self-hosted gateway disables multi-edge relay probing and selection when edgeRelayOrigin mismatches', async (t) => {
  const cleanup = createCleanupStack(t)
  const gateway = await startFakeWsGateway()
  cleanup.add(() => gateway.close())

  gateway.welcome = authorizedWelcome()
  const node = await startBareNode(cleanup, gateway, { udpProbe: null, edgeRelayOrigin: 'https://official.example' })
  await waitFor(() => node.engine.status().gatewayState === 'authorized', 'self-hosted authorized')

  gateway.send({
    type: 'relay-catalog',
    relays: [{ relayId: 'edge-a', origin: 'http://127.0.0.1:19999', name: 'Edge A' }],
    residences: [],
  })
  node.engine.setPreferredRelay('edge-a')
  await sleep(60)
  const status = node.engine.status()
  assert.equal(status.relayRoute, null)
  assert.equal(status.preferredRelayId, null)
  assert.deepEqual(status.relayEdgeProbes, [])
  assert.equal(readPeerNetwork(node.stateFile)?.preferredRelayId, undefined)
})

test('gateway control signaling: manual pending, paused/resume & denied/removed revocation notice', async (t) => {
  const cleanup = createCleanupStack(t)
  const gateway = await startFakeWsGateway()
  cleanup.add(() => gateway.close())

  gateway.welcome = { type: 'welcome', status: 'pending', maxPeers: 8, peers: [] }
  const node = await startBareNode(cleanup, gateway, { udpProbe: null })
  await waitFor(() => node.engine.status().gatewayState === 'pending-approval', 'pending-approval')

  gateway.send({ type: 'welcome', status: 'authorized', maxPeers: 8, peers: [] })
  await waitFor(() => node.engine.status().gatewayState === 'authorized', 'approved to authorized')

  gateway.send({ type: 'paused' })
  await waitFor(() => node.engine.status().gatewayState === 'paused', 'paused via control message')

  gateway.send({ type: 'welcome', status: 'authorized', maxPeers: 4, peers: [] })
  await waitFor(() => node.engine.status().gatewayState === 'authorized', 'resumed to authorized')
  assert.equal(node.engine.status().maxPeers, 4)

  gateway.send({ type: 'denied', reason: 'removed' })
  await waitFor(() => node.engine.status().gatewayState === 'revoked', 'revoked')
  assert.ok(readPeerRevokedNotice(node.stateFile), 'revoked notice persisted')
})

function makeP2pNatSocket(realSocket, clock) {
  const pingSends = []
  const origOn = realSocket.on.bind(realSocket)
  const wrapper = {
    pingSends,
    send(buf, offset, length, port, host, cb) {
      if (typeof length === 'string') {
        cb = port; host = length; port = offset; offset = 0; length = buf.length
      }
      const actualHost = host === '203.0.113.2' ? '127.0.0.1' : host
      if (length >= 4 && buf[offset + 3] === PeerFrameType.PING) pingSends.push(clock.now())
      realSocket.send(buf, offset, length, port, actualHost, cb)
    },
    on(event, listener) {
      if (event === 'message') {
        return origOn('message', (buf, rinfo) => {
          listener(buf, { ...rinfo, address: rinfo.address === '127.0.0.1' ? '203.0.113.2' : rinfo.address })
        })
      }
      return origOn(event, listener)
    },
    once: (...args) => realSocket.once(...args),
    removeListener: (...args) => realSocket.removeListener(...args),
    address: () => realSocket.address(),
    unref: () => realSocket.unref(),
    ref: () => realSocket.ref(),
    bind: (...args) => realSocket.bind(...args),
    close: () => realSocket.close(),
  }
  return wrapper
}

test('T2: onPeerRelayDemoted syncs member state, restores relay ARQ profile, and preserves UDP ciphers; resetPeerForReanchor(false) restores relay ARQ profile', async (t) => {

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-t2-engine-'))
  const clock = manualClock(Date.now())
  const logs = []
  const stateFileA = path.join(home, 'a-state.json')
  const identityA = ensurePeerIdentity(stateFileA)
  const identityB = generatePeerIdentity()
  const rawSocketA = await openUdp()
  const natSocketA = makeP2pNatSocket(rawSocketA, clock)
  const socketB = await openUdp()
  const gateB = makeGate(socketB)

  const wsSockets = []
  let onBinaryFromEngine = null
  const server = http.createServer()
  server.on('upgrade', (req, socket) => {
    wsSockets.push(socket)
    socket.on('error', () => {})
    let buf = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      for (;;) {
        const parsed = readClientFrame(buf)
        if (!parsed) break
        buf = parsed.rest
        if (parsed.opcode === 8) { socket.end(); return }
        if (parsed.opcode === 9) {
          socket.write(Buffer.concat([Buffer.from([0x8a, parsed.payload.length]), parsed.payload]))
          continue
        }
        if (parsed.opcode === 2) {
          onBinaryFromEngine?.(Buffer.from(parsed.payload))
          continue
        }
        if (parsed.opcode !== 1) continue
        let msg
        try { msg = JSON.parse(parsed.payload.toString('utf8')) } catch { continue }
        if (msg?.type === 'auth') {
          socket.write(wsFrame({
            type: 'welcome', status: 'authorized', connSeq: 1, maxPeers: 8,
            peers: [{
              nodeId: identityB.nodeId,
              publicKeyHex: identityB.publicKeyHex,
              name: 'peer-B',
              lanEndpoints: [`203.0.113.2:${socketB.address().port}`],
              reflexiveEndpoint: null,
              connSeq: 1,
            }],
          }))
        }
      }
    })
    const accept = createHash('sha1').update(String(req.headers['sec-websocket-key']) + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write(Buffer.concat([
      Buffer.from(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`),
      wsFrame({ type: 'challenge', challengeHex: 'a1b2c3d4e5f60718' }),
    ]))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  const sendWsBinaryToEngine = (bytes) => {
    const payload = Buffer.from(bytes)
    let hdr
    if (payload.length < 126) hdr = Buffer.from([0x82, payload.length])
    else {
      hdr = Buffer.alloc(4)
      hdr[0] = 0x82; hdr[1] = 126; hdr.writeUInt16BE(payload.length, 2)
    }
    for (const s of wsSockets) if (!s.destroyed) s.write(Buffer.concat([hdr, payload]))
  }

  let dropBInboundFromA = false
  let holdBDataFrames = false
  const heldDataFrames = []
  let mountedFetch = null
  let engine = null
  let muxB = null

  const engineRelayFrames = []
  onBinaryFromEngine = (bytes) => {
    const h = decodeFrameHeader(bytes)
    if (h && h.frameType === PeerFrameType.DATA) {
      engineRelayFrames.push(h)
      if (holdBDataFrames) {
        heldDataFrames.push(bytes)
        return
      }
    }
    muxB?.handleGatewayFrame(bytes)
  }

  muxB = new PeerMux({
    networkId: NET_ID,
    identity: identityB,
    clock,
    sendGatewayBinary: (bytes) => sendWsBinaryToEngine(bytes),
    relayHandler: () => async (req, res) => {
      for await (const _ of req) { /* drain */ }
      res.end('ok-from-b')
    },
    relaySecret: () => 'test',
  })
  muxB.ensureSession(identityA.nodeId, identityA.publicKeyHex, 'node-A')

  const mgrB = new PeerPunchManager({
    networkId: NET_ID,
    identity: identityB,
    socket: gateB,
    clock,
    keepAliveMs: KEEPALIVE_MS,
    keepAliveLostFrames: 3,
    reprobeIntervalMs: 800,
    onEncryptedFrame: (header, plaintext) => {
      if (!dropBInboundFromA) muxB.handleOpenedFrame(header, plaintext)
    },
  })
  await mgrB.ready()

  engine = createPeerEngine({
    stateFile: stateFileA,
    identity: identityA,
    relayPool: {
      maxServers: () => 8,
      mountVirtual: (input) => { mountedFetch = input.fetchImpl; return { entryId: input.entryId, serverId: input.serverId, serverName: input.serverName, displayName: input.serverName } },
      unmountVirtual: () => true,
      updateVirtualName: () => true,
      reconnect: () => Promise.resolve(true),
    },
    relayHandler: () => async (req, res) => {
      for await (const _ of req) { /* drain */ }
      res.end('ok-from-a')
    },
    relaySecret: () => 'test',
    serverName: () => 'node-A',
    udpSocket: natSocketA,
    udpProbe: null,
    clock,
    log: (line) => logs.push(line),
    directMaxRttMs: () => 0,
    punch: { keepAliveMs: KEEPALIVE_MS, keepAliveLostFrames: 3, reprobeIntervalMs: 800 },
  })
  writePeerNetwork(stateFileA, {
    gatewayWsUrl: `ws://127.0.0.1:${port}`,
    gatewayHttpOrigin: `http://127.0.0.1:${port}`,
    networkId: NET_ID,
    joinedAt: 1,
  })
  const cleanup = createCleanupStack(t)
  cleanup.rmTempDir(home)
  cleanup.add(async () => {
    mgrB.close(); muxB.close(); engine.stop()
    for (const s of wsSockets) s.destroy()
    await new Promise((resolve) => server.close(resolve))
  })

  mgrB.beginPunch({ peerNodeId: identityA.nodeId, peerPublicKeyHex: identityA.publicKeyHex, lanEndpoints: [] })
  engine.resumeFromState()
  await waitFor(() => engine.status().peers[0]?.path === 'p2p', 'initial p2p path')
  await waitFor(() => wsSockets.length >= 1, 'engine ws connected')
  muxB.enableRelayPath(identityA.nodeId)
  await waitFor(() => muxB.sessionPath(identityA.nodeId) !== 'none' && muxB.sessions.get(identityA.nodeId)?.ciphers !== null, 'muxB WS ciphers ready')
  muxB.setDirectPath(identityA.nodeId, mgrB.frameSenderFor(identityA.nodeId))
  clock.advance(500)

  // Part 1: resetPeerForReanchor(..., false) must restore relay ARQ window=64 (not leave p2p window=16)
  for (const s of wsSockets) {
    if (!s.destroyed) {
      s.write(wsFrame({
        type: 'punch-coordinate',
        peerNodeId: identityB.nodeId,
        publicKeyHex: identityB.publicKeyHex,
        lanEndpoints: ['203.0.113.2:19999'],
        reflexiveEndpoint: null,
        connSeq: 1,
      }))
    }
  }
  await waitFor(() => logs.some((l) => l.includes('re-anchored') && l.includes('endpoints changed')), 'pure UDP rebind')
  assert.equal(engine.status().peers[0].path, 'relay')

  engineRelayFrames.length = 0
  holdBDataFrames = true
  const reanchorUpload = mountedFetch('http://peer/burst-1', { method: 'POST', body: Buffer.alloc(25 * 1100, 0x41) })
  reanchorUpload.catch(() => {})
  await waitFor(() => engineRelayFrames.length >= 16, 'burst frames sent over WS')
  await sleep(30)
  assert.ok(engineRelayFrames.length >= 25, `resetPeerForReanchor(false) must restore relay window=64, sent ${engineRelayFrames.length}`)
  holdBDataFrames = false
  for (const f of heldDataFrames.splice(0)) muxB.handleGatewayFrame(f)
  assert.equal(await (await reanchorUpload).text(), 'ok-from-b')

  // Part 2: Re-promote to p2p, then B unilaterally demotes to WS while A->B UDP is blackholed
  const socketB2 = await openUdp()
  const gateB2 = makeGate(socketB2)
  mgrB.close()
  const mgrB2 = new PeerPunchManager({
    networkId: NET_ID,
    identity: identityB,
    socket: gateB2,
    clock,
    keepAliveMs: KEEPALIVE_MS,
    keepAliveLostFrames: 3,
    reprobeIntervalMs: 800,
    onEncryptedFrame: (header, plaintext) => {
      if (!dropBInboundFromA) muxB.handleOpenedFrame(header, plaintext)
    },
  })
  await mgrB2.ready()
  cleanup.add(() => mgrB2.close())
  mgrB2.beginPunch({ peerNodeId: identityA.nodeId, peerPublicKeyHex: identityA.publicKeyHex, lanEndpoints: [`127.0.0.1:${rawSocketA.address().port}`] })
  for (const s of wsSockets) {
    if (!s.destroyed) {
      s.write(wsFrame({
        type: 'punch-coordinate',
        peerNodeId: identityB.nodeId,
        publicKeyHex: identityB.publicKeyHex,
        lanEndpoints: [`203.0.113.2:${socketB2.address().port}`],
        reflexiveEndpoint: null,
        connSeq: 1,
      }))
    }
  }
  await waitFor(
    () => engine.status().peers[0]?.path === 'p2p' && mgrB2.peerState(identityA.nodeId)?.state === 'direct',
    'both sides promoted to direct p2p',
  )
  muxB.setDirectPath(identityA.nodeId, mgrB2.frameSenderFor(identityA.nodeId))
  // Advance past the 400ms direct promotion grace window so B's subsequent WS fallback is treated as genuine
  clock.advance(500)

  // B unilaterally switches to WS and sends request while A's UDP is dead
  gateB2.dropAll = true
  dropBInboundFromA = true
  muxB.setRelayPath(identityA.nodeId)
  const bRes = await muxB.createFetchForPeer(identityA.nodeId)('http://peer/from-b')
  assert.equal(await bRes.text(), 'ok-from-a')

  const peerAfter = engine.status().peers[0]
  assert.equal(peerAfter.path, 'relay')
  assert.equal(peerAfter.directDemoted, true)
  assert.equal(peerAfter.directDemoteReason, 'peer-relay')
  assert.equal(peerAfter.rttMs, null)

  // UDP keepalive & ciphers on A must stay alive (never wiping ciphers into a blackhole)
  const pingsBefore = natSocketA.pingSends.length
  clock.advance(KEEPALIVE_MS)
  await sleep(10)
  assert.ok(natSocketA.pingSends.length > pingsBefore, 'onPeerRelayDemoted must preserve UDP session & keepalive')

  // ARQ window must also be restored to 64 (not stuck at p2p's 16)
  engineRelayFrames.length = 0
  holdBDataFrames = true
  const afterDemoteUpload = mountedFetch('http://peer/burst-2', { method: 'POST', body: Buffer.alloc(25 * 1100, 0x42) })
  afterDemoteUpload.catch(() => {})
  await waitFor(() => engineRelayFrames.length >= 16, 'burst-2 frames sent over WS')
  await sleep(30)
  assert.ok(engineRelayFrames.length >= 25, `onPeerRelayDemoted must restore relay window=64, sent ${engineRelayFrames.length}`)
  holdBDataFrames = false
  for (const f of heldDataFrames.splice(0)) muxB.handleGatewayFrame(f)
  assert.equal(await (await afterDemoteUpload).text(), 'ok-from-b')

  // Late UDP frames from B must still decrypt cleanly on A without blackholing
  gateB2.dropAll = false
  dropBInboundFromA = false
  muxB.setDirectPath(identityA.nodeId, mgrB2.frameSenderFor(identityA.nodeId))
  const ac = new AbortController()
  const guard = setTimeout(() => ac.abort(new Error('late UDP request timed out')), 2_000)
  try {
    const lateUdpRes = await muxB.createFetchForPeer(identityA.nodeId)('http://peer/late-udp-after-demote', { signal: ac.signal })
    assert.equal(await lateUdpRes.text(), 'ok-from-a')
  } finally {
    clearTimeout(guard)
  }
  assert.equal(engine.status().peers[0]?.path, 'relay', 'A keeps replying over WS without blackholing inbound UDP')
})

test('T1 version-sync: parseSemver, compareSemver (with prerelease), evaluatePeerVersionSync, and sanitizeConsoleOrigin', () => {
  assert.equal(PEER_WIRE_COMPAT_LEVEL, 1)
  assert.equal(INFERRED_LEGACY_GATEWAY_VERSION, '0.1.0')

  assert.equal(parseSemver(null), null)
  assert.equal(parseSemver(''), null)
  assert.equal(parseSemver('1.2'), null)
  assert.equal(parseSemver('01.2.3'), null)
  assert.equal(parseSemver('1.2.3.4'), null)
  assert.equal(parseSemver('not-a-version'), null)

  assert.equal(compareSemver('0.1.0', '0.2.0'), -1)
  assert.equal(compareSemver('0.2.0', '0.1.0'), 1)
  assert.equal(compareSemver('0.2.0', '0.2.0'), 0)
  assert.equal(compareSemver('1.0.0-alpha', '1.0.0-alpha.1'), -1)
  assert.equal(compareSemver('1.0.0-alpha.1', '1.0.0-1'), 1)
  assert.equal(compareSemver('1.0.0-1', '1.0.0-alpha'), -1)
  assert.equal(compareSemver('1.0.0-alpha.1', '1.0.0-alpha.beta'), -1)
  assert.equal(compareSemver('1.0.0-beta', '1.0.0'), -1)
  assert.equal(compareSemver('2.5.1+build.9', '2.5.1'), 0)

  const legacySync = evaluatePeerVersionSync({
    pluginVersion: '2.5.1',
    recommendedGatewayVersion: '0.2.0',
    gatewayVersion: null,
    recommendedPluginVersion: null,
    maxPeerPluginVersion: null,
    gatewayWireCompatLevel: null,
  })
  assert.equal(legacySync.gatewayVersion, '0.1.0')
  assert.equal(legacySync.inferredLegacyGateway, true)
  assert.equal(legacySync.gatewayOutdated, true)
  assert.equal(legacySync.pluginOutdated, false)
  assert.equal(legacySync.newerPluginVersion, null)
  assert.equal(legacySync.wireCompatLevel, 1)

  const patchPluginSync = evaluatePeerVersionSync({
    pluginVersion: '2.5.2',
    recommendedGatewayVersion: '0.2.0',
    gatewayVersion: '0.2.0',
    recommendedPluginVersion: '2.5.1',
    maxPeerPluginVersion: '2.5.2',
    gatewayWireCompatLevel: 1,
  })
  assert.equal(patchPluginSync.gatewayVersion, '0.2.0')
  assert.equal(patchPluginSync.inferredLegacyGateway, false)
  assert.equal(patchPluginSync.gatewayOutdated, false)
  assert.equal(patchPluginSync.pluginOutdated, false)
  assert.equal(patchPluginSync.newerPluginVersion, null)

  const newerPeerSync = evaluatePeerVersionSync({
    pluginVersion: '2.5.1',
    recommendedGatewayVersion: '0.2.0',
    gatewayVersion: '0.2.0',
    recommendedPluginVersion: '2.5.2',
    maxPeerPluginVersion: '2.6.0',
    gatewayWireCompatLevel: 1,
  })
  assert.equal(newerPeerSync.pluginOutdated, true)
  assert.equal(newerPeerSync.newerPluginVersion, '2.6.0')
  assert.equal(newerPeerSync.gatewayOutdated, false)

  assert.equal(
    sanitizeConsoleOrigin('https://user:pass@gw.example.com:8443/networks/abc?foo=1#superSecretJoinKey'),
    'https://gw.example.com:8443',
  )
  assert.equal(sanitizeConsoleOrigin('http://192.168.1.50:19393/#key'), 'http://192.168.1.50:19393')
  assert.equal(sanitizeConsoleOrigin('javascript:alert(1)'), null)
  assert.equal(sanitizeConsoleOrigin('data:text/html,hi'), null)
  assert.equal(sanitizeConsoleOrigin('ws://127.0.0.1:19393'), null)
  assert.equal(sanitizeConsoleOrigin('not a url'), null)

  const k1 = versionDismissKey('gateway', 'https://gw.example.com/path#joinKey', '0.2.0')
  const k2 = versionDismissKey('gateway', 'https://gw.example.com', '0.3.0')
  assert.notEqual(k1, k2)
  assert.ok(!k1.includes('joinKey'))
})

test('T2 ws-version-handshake: legacy 0.1.0 inference, peer-joined pluginOutdated, and version-incompatible stops reconnect', async (t) => {
  const cleanup = createCleanupStack(t)
  const gateway = await startFakeWsGateway()
  cleanup.add(() => gateway.close())

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-t2-engine-'))
  cleanup.rmTempDir(home)
  const stateFile = path.join(home, 'zen-remote-state.json')
  const identity = ensurePeerIdentity(stateFile)
  const networkId = randomHex(8)
  writePeerNetwork(stateFile, {
    gatewayWsUrl: `ws://127.0.0.1:${gateway.port}`,
    gatewayHttpOrigin: `http://127.0.0.1:${gateway.port}`,
    networkId,
    joinedAt: 1,
  })

  gateway.welcome = authorizedWelcome()
  const mounted = new Map()
  const engine = createPeerEngine({
    stateFile,
    identity,
    pluginVersion: () => '2.5.1',
    recommendedGatewayVersion: () => '0.2.0',
    relayPool: {
      maxServers: () => 8,
      mountVirtual: (entry) => mounted.set(entry.id, entry),
      unmountVirtual: (id) => mounted.delete(id),
      updateVirtualName: () => {},
      reconnect: () => {},
    },
    relayHandler: () => undefined,
    relaySecret: () => 'test',
    serverName: () => 't2-node',
    udpProbe: null,
    wsReconnectBaseMs: 30,
  })
  cleanup.add(() => engine.stop())
  engine.resumeFromState()
  await waitFor(() => engine.status().gatewayState === 'authorized', 'legacy gateway authorized')
  const legacyStatus = engine.status()
  assert.equal(legacyStatus.versionSync.gatewayVersion, '0.1.0')
  assert.equal(legacyStatus.versionSync.inferredLegacyGateway, true)
  assert.equal(legacyStatus.versionSync.gatewayOutdated, true)
  assert.equal(legacyStatus.versionSync.pluginOutdated, false)

  gateway.welcome = authorizedWelcome({
    gatewayVersion: '0.2.0',
    recommendedPluginVersion: null,
    wireCompatLevel: 1,
  })
  gateway.dropCurrentConnection()
  await waitFor(() => engine.status().versionSync.gatewayVersion === '0.2.0', 'new gateway version seen')
  assert.equal(engine.status().versionSync.inferredLegacyGateway, false)
  assert.equal(engine.status().versionSync.gatewayOutdated, false)

  const peerId = generatePeerIdentity()
  gateway.send({
    type: 'peer-joined',
    nodeId: peerId.nodeId,
    publicKeyHex: peerId.publicKeyHex,
    name: 'newer-peer',
    lanEndpoints: [],
    reflexiveEndpoint: null,
    pluginVersion: '2.6.0',
    connSeq: 1,
  })
  await waitFor(() => engine.status().peers.length === 1, 'peer-joined recorded')
  const afterJoin = engine.status()
  assert.equal(afterJoin.peers[0].pluginVersion, '2.6.0')
  assert.equal(afterJoin.versionSync.pluginOutdated, true)
  assert.equal(afterJoin.versionSync.newerPluginVersion, '2.6.0')

  const upgradesBefore = gateway.upgradeCount()
  gateway.send({
    type: 'denied',
    reason: 'version-incompatible:plugin-too-old',
    gatewayVersion: '0.5.0',
  })
  await waitFor(() => engine.status().gatewayState === 'incompatible', 'gatewayState incompatible')
  assert.equal(engine.status().deniedReason, 'version-incompatible:plugin-too-old')
  assert.equal(engine.status().peers.length, 0)
  await sleep(100)
  assert.equal(gateway.upgradeCount(), upgradesBefore, 'version-incompatible must not auto-reconnect')
})

test('fast 200ms follow-up RTT probe promotes under cap=300 without waiting 5s keepalive, and 6s grace absorbs asymmetric peer keepalive skew', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-fast-promote-'))
  const clock = manualClock(Date.now())
  const stateFileA = path.join(home, 'a-state.json')
  const identityA = ensurePeerIdentity(stateFileA)
  const identityB = generatePeerIdentity()
  const socketA = await openUdp()
  const socketB = await openUdp()
  const gateB = makeGate(socketB)
  gateB.dropFirstPing = false
  gateB.pongDelayMs = 10

  const wsSockets = []
  let onBinaryFromEngine = null
  const server = http.createServer()
  server.on('upgrade', (req, socket) => {
    wsSockets.push(socket)
    socket.on('error', () => {})
    let buf = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      for (;;) {
        const parsed = readClientFrame(buf)
        if (!parsed) break
        buf = parsed.rest
        if (parsed.opcode === 8) { socket.end(); return }
        if (parsed.opcode === 9) {
          socket.write(Buffer.concat([Buffer.from([0x8a, parsed.payload.length]), parsed.payload]))
          continue
        }
        if (parsed.opcode === 2) {
          onBinaryFromEngine?.(Buffer.from(parsed.payload))
          continue
        }
        if (parsed.opcode !== 1) continue
        let msg
        try { msg = JSON.parse(parsed.payload.toString('utf8')) } catch { continue }
        if (msg?.type === 'auth') {
          socket.write(wsFrame({
            type: 'welcome', status: 'authorized', connSeq: 1, maxPeers: 8,
            peers: [{
              nodeId: identityB.nodeId,
              publicKeyHex: identityB.publicKeyHex,
              name: 'peer-B',
              lanEndpoints: [`127.0.0.1:${socketB.address().port}`],
              reflexiveEndpoint: null,
              connSeq: 1,
            }],
          }))
        }
      }
    })
    const accept = createHash('sha1').update(String(req.headers['sec-websocket-key']) + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write(Buffer.concat([
      Buffer.from(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`),
      wsFrame({ type: 'challenge', challengeHex: 'a1b2c3d4e5f60718' }),
    ]))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  const sendWsBinaryToEngine = (bytes) => {
    const payload = Buffer.from(bytes)
    let hdr
    if (payload.length < 126) hdr = Buffer.from([0x82, payload.length])
    else {
      hdr = Buffer.alloc(4)
      hdr[0] = 0x82; hdr[1] = 126; hdr.writeUInt16BE(payload.length, 2)
    }
    for (const s of wsSockets) if (!s.destroyed) s.write(Buffer.concat([hdr, payload]))
  }

  let muxB = null
  const engine = createPeerEngine({
    stateFile: stateFileA,
    identity: identityA,
    relayPool: {
      maxServers: () => 8,
      mountVirtual: (input) => ({ entryId: input.entryId, serverId: input.serverId, serverName: input.serverName, displayName: input.serverName }),
      unmountVirtual: () => true,
      updateVirtualName: () => true,
      reconnect: () => Promise.resolve(true),
    },
    relayHandler: () => async (req, res) => {
      for await (const _ of req) { /* drain */ }
      res.end('ok-from-a')
    },
    relaySecret: () => 'test',
    serverName: () => 'node-A',
    udpSocket: socketA,
    udpProbe: null,
    clock,
    directMaxRttMs: () => 300,
    punch: { keepAliveMs: 5_000, keepAliveLostFrames: 3 },
  })
  const mgrB = new PeerPunchManager({
    networkId: NET_ID,
    identity: identityB,
    socket: gateB,
    clock,
    keepAliveMs: 5_000,
    keepAliveLostFrames: 3,
    onEncryptedFrame: (header, plaintext) => {
      muxB?.handleOpenedFrame(header, plaintext)
    },
  })
  await mgrB.ready()
  muxB = new PeerMux({
    networkId: NET_ID,
    identity: identityB,
    clock,
    sendGatewayBinary: (bytes) => sendWsBinaryToEngine(bytes),
    relayHandler: () => undefined,
    relaySecret: () => 'test',
  })
  muxB.ensureSession(identityA.nodeId, identityA.publicKeyHex, 'node-A')
  onBinaryFromEngine = (bytes) => muxB.handleGatewayFrame(bytes)

  writePeerNetwork(stateFileA, {
    gatewayWsUrl: `ws://127.0.0.1:${port}`,
    gatewayHttpOrigin: `http://127.0.0.1:${port}`,
    networkId: NET_ID,
    joinedAt: 1,
  })
  t.after(async () => {
    mgrB.close(); muxB.close(); engine.stop()
    for (const s of wsSockets) s.destroy()
    await new Promise((resolve) => server.close(resolve))
    fs.rmSync(home, { recursive: true, force: true })
  })

  engine.resumeFromState()
  await waitFor(() => wsSockets.length >= 1 && engine.status().gatewayState === 'authorized', 'engine ws connected')
  mgrB.beginPunch({ peerNodeId: identityA.nodeId, peerPublicKeyHex: identityA.publicKeyHex, lanEndpoints: [`127.0.0.1:${socketA.address().port}`] })
  muxB.enableRelayPath(identityA.nodeId)
  await waitFor(() => muxB.sessionPath(identityA.nodeId) !== 'none', 'muxB WS relay ready')
  await waitFor(() => mgrB.peerState(identityA.nodeId)?.state === 'direct', 'both punch managers direct')
  await sleep(30)

  // Step in 50ms virtual ticks (<500ms total << 5000ms keepalive) so an in-flight UDP
  // PING/PONG never jumps past the 210ms (cap*0.7) promote threshold on slow runners.
  for (let stepped = 0; stepped < 480; stepped += 50) {
    if (engine.status().peers[0]?.path === 'lan') break
    clock.advance(50)
    await sleep(15)
  }
  await waitFor(() => engine.status().peers[0]?.path === 'lan', 'promoted within <500ms virtual time via fast follow-up probe')

  // Peer stays on WS for 2500ms (> old 400ms, < new 6000ms cap-aware grace): must absorb WS traffic without bouncing back to relay
  clock.advance(2_500)
  const ac = new AbortController()
  const guard = setTimeout(() => ac.abort(new Error('skew-ws fetch timed out')), 2_000)
  try {
    const res = await muxB.createFetchForPeer(identityA.nodeId)('http://peer/skew-ws', { signal: ac.signal })
    assert.equal(await res.text(), 'ok-from-a')
  } finally {
    clearTimeout(guard)
  }
  assert.equal(engine.status().peers[0]?.path, 'lan', '6s grace absorbs asymmetric peer keepalive skew without demoting')
})

function makeControllableUdp(realSocket, shouldDropSend) {
  return {
    send(buf, offset, length, port, host, cb) {
      if (typeof length === 'string') {
        cb = port; host = length; port = offset; offset = 0; length = buf.length
      }
      const slice = buf.subarray(offset, offset + length)
      const hdr = decodeFrameHeader(slice)
      if (shouldDropSend(slice, hdr)) {
        if (typeof cb === 'function') cb()
        return
      }
      realSocket.send(buf, offset, length, port, host, cb)
    },
    on: (...args) => realSocket.on(...args),
    once: (...args) => realSocket.once(...args),
    removeListener: (...args) => realSocket.removeListener(...args),
    address: () => realSocket.address(),
    unref: () => realSocket.unref(),
    ref: () => realSocket.ref(),
    bind: (...args) => realSocket.bind(...args),
    close: () => realSocket.close(),
  }
}

async function buildDualEnginePair(t, { directCap = 300, bHandlerReadyInitially = true, relayHandlerWaitMs } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-t5-dual-'))
  const clock = manualClock(Date.now())
  const logsA = []
  const logsB = []
  const stateFileA = path.join(home, 'a-state.json')
  const stateFileB = path.join(home, 'b-state.json')
  const identityA = ensurePeerIdentity(stateFileA)
  const identityB = ensurePeerIdentity(stateFileB)
  const rawSocketA = await openUdp()
  const rawSocketB = await openUdp()

  const netFilter = {
    dropAtoB: false,
    dropBtoA: false,
    dropBtoAPongs: false,
    dropUdpData: false,
  }

  const udpA = makeControllableUdp(rawSocketA, (_slice, hdr) => {
    if (netFilter.dropAtoB) return true
    if (netFilter.dropUdpData && hdr && hdr.frameType === PeerFrameType.DATA) return true
    return false
  })
  const udpB = makeControllableUdp(rawSocketB, (_slice, hdr) => {
    if (netFilter.dropBtoA) return true
    if (netFilter.dropBtoAPongs && hdr && hdr.frameType === PeerFrameType.PONG) return true
    if (netFilter.dropUdpData && hdr && hdr.frameType === PeerFrameType.DATA) return true
    return false
  })

  const wsSockets = new Set()
  const wsByNode = new Map()
  const writeWsBinary = (socket, bytes) => {
    if (!socket || socket.destroyed) return
    const payload = Buffer.from(bytes)
    let hdr
    if (payload.length < 126) hdr = Buffer.from([0x82, payload.length])
    else {
      hdr = Buffer.alloc(4)
      hdr[0] = 0x82; hdr[1] = 126; hdr.writeUInt16BE(payload.length, 2)
    }
    socket.write(Buffer.concat([hdr, payload]))
  }

  const server = http.createServer()
  server.on('upgrade', (req, socket) => {
    wsSockets.add(socket)
    socket.on('error', () => {})
    let buf = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      for (;;) {
        const parsed = readClientFrame(buf)
        if (!parsed) break
        buf = parsed.rest
        if (parsed.opcode === 8) { socket.end(); return }
        if (parsed.opcode === 9) {
          socket.write(Buffer.concat([Buffer.from([0x8a, parsed.payload.length]), parsed.payload]))
          continue
        }
        if (parsed.opcode === 2) {
          const hdr = decodeFrameHeader(parsed.payload)
          if (hdr) {
            const dst = wsByNode.get(hdr.dstNodeId.toLowerCase())
            writeWsBinary(dst, parsed.payload)
          }
          continue
        }
        if (parsed.opcode !== 1) continue
        let msg
        try { msg = JSON.parse(parsed.payload.toString('utf8')) } catch { continue }
        if (msg?.type === 'auth' && typeof msg.nodeId === 'string') {
          const nid = msg.nodeId.toLowerCase()
          wsByNode.set(nid, socket)
          const other = nid === identityA.nodeId
            ? {
                nodeId: identityB.nodeId,
                publicKeyHex: identityB.publicKeyHex,
                name: 'node-B',
                lanEndpoints: [endpointOf(rawSocketB)],
                reflexiveEndpoint: null,
                connSeq: 1,
                pluginVersion: '2.5.3',
              }
            : {
                nodeId: identityA.nodeId,
                publicKeyHex: identityA.publicKeyHex,
                name: 'node-A',
                lanEndpoints: [endpointOf(rawSocketA)],
                reflexiveEndpoint: null,
                connSeq: 1,
                pluginVersion: '2.5.3',
              }
          socket.write(wsFrame({
            type: 'welcome',
            status: 'authorized',
            connSeq: 1,
            maxPeers: 8,
            peerDirectMaxRttMs: directCap,
            gatewayVersion: '0.2.0',
            wireCompatLevel: 1,
            peers: [other],
          }))
        }
      }
    })
    const accept = createHash('sha1').update(String(req.headers['sec-websocket-key']) + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write(Buffer.concat([
      Buffer.from(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`),
      wsFrame({ type: 'challenge', challengeHex: 'a1b2c3d4e5f60718' }),
    ]))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  let fetchAtoB = null
  let fetchBtoA = null
  const defaultHandlerA = async (req, res) => {
    for await (const _ of req) { /* drain */ }
    res.end('ok-from-a')
  }
  const defaultHandlerB = async (req, res) => {
    for await (const _ of req) { /* drain */ }
    res.end('ok-from-b')
  }
  let activeHandlerB = bHandlerReadyInitially ? defaultHandlerB : undefined

  const engineA = createPeerEngine({
    stateFile: stateFileA,
    identity: identityA,
    pluginVersion: () => '2.5.3',
    recommendedGatewayVersion: () => '0.2.0',
    relayPool: {
      maxServers: () => 8,
      mountVirtual: (input) => { fetchAtoB = input.fetchImpl; return { entryId: input.entryId, serverId: input.serverId, serverName: input.serverName, displayName: input.serverName } },
      unmountVirtual: () => true,
      updateVirtualName: () => true,
      reconnect: () => Promise.resolve(true),
    },
    relayHandler: () => defaultHandlerA,
    relaySecret: () => 'test',
    serverName: () => 'node-A',
    udpSocket: udpA,
    udpProbe: null,
    clock,
    log: (line) => logsA.push(line),
    directMaxRttMs: () => directCap,
    ...(relayHandlerWaitMs !== undefined ? { relayHandlerWaitMs } : {}),
    punch: { keepAliveMs: 5_000, keepAliveLostFrames: 3 },
  })

  const engineB = createPeerEngine({
    stateFile: stateFileB,
    identity: identityB,
    pluginVersion: () => '2.5.3',
    recommendedGatewayVersion: () => '0.2.0',
    relayPool: {
      maxServers: () => 8,
      mountVirtual: (input) => { fetchBtoA = input.fetchImpl; return { entryId: input.entryId, serverId: input.serverId, serverName: input.serverName, displayName: input.serverName } },
      unmountVirtual: () => true,
      updateVirtualName: () => true,
      reconnect: () => Promise.resolve(true),
    },
    relayHandler: () => activeHandlerB,
    relaySecret: () => 'test',
    serverName: () => 'node-B',
    udpSocket: udpB,
    udpProbe: null,
    clock,
    log: (line) => logsB.push(line),
    directMaxRttMs: () => directCap,
    ...(relayHandlerWaitMs !== undefined ? { relayHandlerWaitMs } : {}),
    punch: { keepAliveMs: 5_000, keepAliveLostFrames: 3 },
  })

  for (const sf of [stateFileA, stateFileB]) {
    writePeerNetwork(sf, {
      gatewayWsUrl: `ws://127.0.0.1:${port}`,
      gatewayHttpOrigin: `http://127.0.0.1:${port}`,
      networkId: NET_ID,
      joinedAt: 1,
    })
  }

  t.after(async () => {
    const cA = waitClose(rawSocketA)
    const cB = waitClose(rawSocketB)
    engineA.stop()
    engineB.stop()
    await Promise.all([cA, cB])
    for (const s of wsSockets) s.destroy()
    await new Promise((resolve) => server.close(resolve))
    fs.rmSync(home, { recursive: true, force: true })
  })

  engineA.resumeFromState()
  engineB.resumeFromState()
  await waitFor(
    () => wsByNode.size === 2 && logsA.some((l) => l.includes('direct ready')) && logsB.some((l) => l.includes('direct ready')),
    'both engines connected and direct ready',
  )

  const stepClock = async (totalMs, stepMs = 100) => {
    for (let left = totalMs; left > 0; left -= stepMs) {
      clock.advance(Math.min(stepMs, left))
      await sleep(6)
    }
  }

  const sendControlTo = (nodeId, msg) => {
    const s = wsByNode.get(nodeId.toLowerCase())
    if (s && !s.destroyed) s.write(wsFrame(msg))
  }

  return {
    clock,
    stepClock,
    engineA,
    engineB,
    identityA,
    identityB,
    rawSocketA,
    rawSocketB,
    netFilter,
    logsA,
    logsB,
    sendControlTo,
    getFetchAtoB: () => fetchAtoB,
    getFetchBtoA: () => fetchBtoA,
    enableHandlerB: () => { activeHandlerB = defaultHandlerB },
  }
}

test('T5: punch-coordinate preserves pluginVersion, re-anchor suppresses demote beacon, and local/peer 30s cooldown prevents ping-pong until expiry', async (t) => {
  const env = await buildDualEnginePair(t, { directCap: 300 })

  await env.stepClock(500, 100)
  await waitFor(
    () => env.engineA.status().peers[0]?.path === 'lan' && env.engineB.status().peers[0]?.path === 'lan',
    'initial dual direct promotion',
  )
  assert.equal(env.engineA.status().peers[0].pluginVersion, '2.5.3')
  assert.equal(env.engineB.status().peers[0].pluginVersion, '2.5.3')

  env.sendControlTo(env.identityA.nodeId, {
    type: 'punch-coordinate',
    peerNodeId: env.identityB.nodeId,
    publicKeyHex: env.identityB.publicKeyHex,
    lanEndpoints: [endpointOf(env.rawSocketB), '127.0.0.1:19999'],
    reflexiveEndpoint: null,
    connSeq: 1,
  })
  await sleep(20)
  assert.equal(env.engineA.status().peers[0].pluginVersion, '2.5.3', 'missing pluginVersion on punch-coordinate must not wipe version')

  env.sendControlTo(env.identityA.nodeId, {
    type: 'punch-coordinate',
    peerNodeId: env.identityB.nodeId,
    publicKeyHex: env.identityB.publicKeyHex,
    lanEndpoints: ['127.0.0.1:19999'],
    reflexiveEndpoint: null,
    connSeq: 1,
  })
  await waitFor(() => env.logsA.some((l) => l.includes('re-anchored') && l.includes('endpoints changed')), 'A re-anchored')
  await sleep(30)
  assert.equal(env.engineB.status().peers[0].directDemoted, false, 're-anchor on A must not send WS demote beacon that marks B demoted')
  assert.equal(env.logsB.some((l) => l.includes('demoted to relay')), false, 'B must not receive peer relay demotion from A re-anchor')
  env.sendControlTo(env.identityA.nodeId, {
    type: 'punch-coordinate',
    peerNodeId: env.identityB.nodeId,
    publicKeyHex: env.identityB.publicKeyHex,
    lanEndpoints: [endpointOf(env.rawSocketB)],
    reflexiveEndpoint: null,
    connSeq: 1,
  })
  // Both sides immediately re-promote within <500ms without a 30s peerRelayHoldUntil cooldown
  await waitFor(
    () => env.logsA.filter((l) => l.includes('direct ready')).length >= 2,
    'A direct ready after re-anchor',
  )
  await env.stepClock(450, 100)
  await waitFor(
    () => env.engineA.status().peers[0]?.path === 'lan' && env.engineB.status().peers[0]?.path === 'lan',
    'both A and B re-promote in <500ms after re-anchor without 30s hold',
  )

  // Advance to t=5400ms (just before the 5000ms keepalive tick at t=5500ms after the t=500ms re-anchor)
  await env.stepClock(4_450, 200)
  await waitFor(
    () => env.engineA.status().peers[0]?.path === 'lan' && env.engineB.status().peers[0]?.path === 'lan',
    'both back on lan before asymmetric demotion',
  )

  // Case 1: Induce active demotion on A (drop B->A PONGs for 1 cycle -> ~3s pingRetry demotes A and sends WS beacon to B)
  env.netFilter.dropBtoAPongs = true
  await env.stepClock(3_300, 150)
  await waitFor(
    () => env.engineA.status().peers[0]?.path === 'relay' && env.engineB.status().peers[0]?.path === 'relay',
    'A demoted and B synced to relay with 30s hold',
  )
  assert.equal(env.engineB.status().peers[0].directDemoted, true)

  // Restore UDP and advance 10s (still well inside 30s PEER_RELAY_HOLD_MS cooldown):
  // Neither A nor B may ping-pong back to direct during the 30s cooldown.
  env.netFilter.dropBtoAPongs = false
  await env.stepClock(10_000, 150)
  assert.equal(env.engineA.status().peers[0]?.path, 'relay', 'A must remain on relay during 30s local cooldown')
  assert.equal(env.engineB.status().peers[0]?.path, 'relay', 'B must remain on relay during 30s peer cooldown')

  // Advance past the remaining 30s hold (~20s cooldown + keepalive + fast probe): both recover to lan
  await env.stepClock(20_000, 100)
  for (let stepped = 0; stepped < 15_000; stepped += 50) {
    if (env.engineA.status().peers[0]?.path === 'lan' && env.engineB.status().peers[0]?.path === 'lan') break
    env.clock.advance(50)
    await sleep(10)
  }
  assert.equal(env.engineA.status().peers[0]?.path, 'lan', 'A recovers to lan once 30s cooldown expires')
  assert.equal(env.engineB.status().peers[0]?.path, 'lan', 'B recovers to lan once 30s cooldown expires')
  assert.equal(env.engineA.status().peers[0].directDemoted, false)
  assert.equal(env.engineB.status().peers[0].directDemoted, false)
})

test('T5: one-way UDP blackhole and Ping-ok/Data-blackhole both demote symmetrically in ~3-4s via WS demote beacon and recover bidirectional HTTP', async (t) => {
  // Part (a): One-way UDP loss (B -> A dropped while A -> B still reaches B)
  {
    const env = await buildDualEnginePair(t, { directCap: 300 })
    await env.stepClock(500, 100)
    await waitFor(
      () => env.engineA.status().peers[0]?.path === 'lan' && env.engineB.status().peers[0]?.path === 'lan',
      'both promoted to lan',
    )

    // Advance to just before the 5000ms keepalive tick, then blackhole B -> A UDP
    await env.stepClock(4_400, 200)
    env.netFilter.dropBtoA = true

    // Advance 3_300ms (t=5000 tick -> +1500ms retry miss#1 -> +1500ms miss#2 at t=8000, ~3.0s after tick)
    await env.stepClock(3_300, 150)
    await waitFor(
      () => env.engineA.status().peers[0]?.path === 'relay' && env.engineB.status().peers[0]?.path === 'relay',
      'both A and B demote to relay within ~3s of keepalive tick despite one-way A->B UDP keeping B lastSeen fresh',
    )

    const resA = await env.getFetchAtoB()('http://peer/after-oneway-a')
    assert.equal(await resA.text(), 'ok-from-b')
    const resB = await env.getFetchBtoA()('http://peer/after-oneway-b')
    assert.equal(await resB.text(), 'ok-from-a')
  }

  // Part (b): Small PING/PONG pass, but DATA frames are blackholed on UDP + cold-start relayHandlerWaitMs
  {
    const env = await buildDualEnginePair(t, { directCap: 300, bHandlerReadyInitially: false })
    await env.stepClock(500, 100)
    await waitFor(
      () => env.engineA.status().peers[0]?.path === 'lan' && env.engineB.status().peers[0]?.path === 'lan',
      'both promoted to lan',
    )

    // Cold-start request arrives while B's relayHandler is still undefined, then B mounts handler 150ms later
    const coldReq = env.getFetchAtoB()('http://peer/cold-start')
    await env.stepClock(150, 50)
    env.enableHandlerB()
    await env.stepClock(100, 50)
    const coldRes = await coldReq
    assert.equal(coldRes.status, 200, 'engine default relayHandlerWaitMs=3000 waits for cold-start handler instead of returning 503')
    assert.equal(await coldRes.text(), 'ok-from-b')

    // Now drop only UDP DATA frames (PING/PONG continue passing)
    env.netFilter.dropUdpData = true
    const stalledReq = env.getFetchAtoB()('http://peer/data-blackhole')
    // Advance ~4.2s for ARQ zero-SACK stall detection (stallSuspectMs=3500; with Karn SRTT ~50ms stepClock granularity RTO=160->4120ms)
    await env.stepClock(4_200, 100)
    await waitFor(
      () => env.engineA.status().peers[0]?.path === 'relay' && env.engineB.status().peers[0]?.path === 'relay',
      'ARQ stall on A demotes both A and B to relay within ~3.8s',
    )
    assert.ok(env.logsA.some((l) => l.includes('direct arq stalled')), 'A logged direct arq stalled')
    assert.equal(env.engineA.status().peers[0].directDemoteReason, 'path-lost', 'an ARQ stall is a lost path, not an RTT-cap demotion')
    assert.equal(await (await stalledReq).text(), 'ok-from-b', 'in-flight stalled request transparently flushes over WS')

    const reverseRes = await env.getFetchBtoA()('http://peer/reverse-after-stall')
    assert.equal(await reverseRes.text(), 'ok-from-a')

    // The punch loss deadline lands later in the same outage; the specific ARQ
    // demote reason must survive it instead of being flattened to path-lost.
    env.netFilter.dropBtoA = true
    for (let i = 0; i < 100 && env.engineA.status().punchCounters.directLost === 0; i++) {
      env.clock.advance(500)
      await sleep(6)
    }
    assert.ok(env.engineA.status().punchCounters.directLost >= 1, 'punch loss deadline landed after the ARQ demote')
    assert.equal(
      env.engineA.status().peers[0].lastDirectDemoteReason,
      'arq-stalled',
      'a later onDirectLost in the same outage must preserve the specific arq-stalled reason',
    )
  }
})

test('Task 4: relay ARQ profile uses window=160 (p2p stays 16) and onPunchFallback applies relay profile', async (t) => {
  const cleanup = createCleanupStack(t)
  const clock = manualClock(Date.now())
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-t4-fallback-'))
  cleanup.rmTempDir(dir)
  const stateFile = path.join(dir, 'peer.json')
  const identityA = ensurePeerIdentity(stateFile)
  const identityB = generatePeerIdentity()

  const wsSockets = []
  let wsDataFrames = 0
  let muxB
  const server = http.createServer()
  server.on('upgrade', (req, socket) => {
    wsSockets.push(socket)
    socket.on('error', () => {})
    let buf = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      for (;;) {
        const parsed = readClientFrame(buf)
        if (!parsed) break
        buf = parsed.rest
        if (parsed.opcode === 8) { socket.end(); return }
        if (parsed.opcode === 2) {
          const frameBuf = Buffer.from(parsed.payload)
          const hdr = decodeFrameHeader(frameBuf)
          if (hdr !== null && hdr.frameType === PeerFrameType.HELLO) {
            muxB?.handleGatewayFrame(frameBuf)
          } else if (hdr !== null && hdr.frameType === PeerFrameType.DATA) {
            wsDataFrames += 1
          }
          continue
        }
        if (parsed.opcode !== 1) continue
        let msg
        try { msg = JSON.parse(parsed.payload.toString('utf8')) } catch { continue }
        if (msg?.type === 'auth') {
          socket.write(wsFrame({
            type: 'welcome',
            status: 'authorized',
            connSeq: 1,
            maxPeers: 8,
            gatewayVersion: '0.2.0',
            wireCompatLevel: 1,
            directMaxRttMs: 300,
            peers: [{
              nodeId: identityB.nodeId,
              publicKeyHex: identityB.publicKeyHex,
              name: 'B',
              lanEndpoints: ['203.0.113.99:19999'],
              reflexiveEndpoint: null,
              connSeq: 1,
            }],
          }))
        }
      }
    })
    const accept = createHash('sha1').update(String(req.headers['sec-websocket-key']) + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write(Buffer.concat([
      Buffer.from(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`),
      wsFrame({ type: 'challenge', challengeHex: 'a1b2c3d4e5f60718' }),
    ]))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  writePeerNetwork(stateFile, {
    networkId: NET_ID,
    gatewayWsUrl: `ws://127.0.0.1:${port}`,
    gatewayHttpOrigin: `http://127.0.0.1:${port}`,
    joinedAt: 1,
  })
  cleanup.add(async () => {
    for (const s of wsSockets) s.destroy()
    await new Promise((resolve) => server.close(resolve))
  })

  muxB = new PeerMux({
    networkId: NET_ID,
    identity: identityB,
    clock,
    sendGatewayBinary: (bytes) => {
      const payload = Buffer.from(bytes)
      const hdr = payload.length < 126
        ? Buffer.from([0x82, payload.length])
        : Buffer.from([0x82, 126, (payload.length >> 8) & 0xff, payload.length & 0xff])
      for (const s of wsSockets) if (!s.destroyed) s.write(Buffer.concat([hdr, payload]))
    },
    relayHandler: () => async (_req, res) => { res.end('ok') },
    relaySecret: () => 'secret',
  })
  muxB.ensureSession(identityA.nodeId, identityA.publicKeyHex, 'node-A')
  cleanup.add(() => muxB.close())

  let mountedFetch
  const engine = createPeerEngine({
    stateFile,
    identity: identityA,
    clock,
    relayHandler: () => async (_req, res) => { res.end('ok') },
    relaySecret: () => 'secret',
    serverName: () => 'node-A',
    udpProbe: null,
    relayPool: {
      maxServers: () => 8,
      mountVirtual: (input) => {
        mountedFetch = input.fetchImpl
        return { entryId: input.entryId, serverId: input.serverId, serverName: input.serverName, displayName: input.serverName }
      },
      unmountVirtual: () => true,
      updateVirtualName: () => true,
      reconnect: () => Promise.resolve(true),
    },
    punch: { punchWindowMs: 200 },
  })
  cleanup.add(() => engine.stop())
  engine.resumeFromState()
  await waitFor(() => wsSockets.length >= 1 && mountedFetch !== undefined, 'engine mounted peer')

  // Advance past punchWindowMs so onPunchFallback fires and applies relay ARQ profile (window=160)
  clock.advance(250)
  await waitFor(() => engine.status().peers[0]?.path === 'relay', 'punch fallback to relay')
  await waitFor(() => muxB.sessions.get(identityA.nodeId)?.ciphers !== null, 'WS handshake completed')

  // Burst 100 chunks (~115 KiB) without forwarding DATA frames to muxB (no SACKs).
  // Old window=64 caps at 64 DATA frames; relay window=256 pumps >=100 DATA frames!
  wsDataFrames = 0
  const burstPromise = mountedFetch('http://peer/burst-160', { method: 'POST', body: Buffer.alloc(100 * 1151, 0x55) })
  burstPromise.catch(() => {})
  await sleep(60)
  assert.ok(wsDataFrames >= 100, `expected >=100 inflight DATA frames under relay window=256, got ${wsDataFrames}`)
})

test('Task 5: demoteDirect enforces 30s local cooldown and ACK(0) probe does not clear peerRelayHoldUntil or triggerFastProbe', async (t) => {
  const env = await buildRttPair(t, { cap: 300 })
  await env.waitReady()
  await env.sample(50)
  await env.sample(50)
  assert.equal(env.peerOf().path, 'lan')

  // Induce local demoteDirect via sustained RTT > cap
  await env.sample(2000)
  await env.sample(2000)
  assert.equal(env.peerOf().path, 'relay')
  assert.equal(env.peerOf().directDemoteReason, 'rtt-cap')
  const demotedAt = env.clock.now()

  // Simulate peer sending an encrypted ACK(streamId=0) probe while local 30s cooldown is active:
  // onEncryptedFrame must NOT clear peerRelayHoldUntil or trigger fast probe, and good RTT samples
  // inside 30s must NOT promote.
  let fastProbePing = false
  env.gateB.onPing = () => { fastProbePing = true }
  const senderB = env.mgrB.frameSenderFor(env.identityA.nodeId)
  senderB(PeerFrameType.ACK, 0, Buffer.alloc(0), 0)
  await sleep(30)
  env.gateB.onPing = null
  assert.equal(fastProbePing, false, 'ACK(0) probe during active cooldown must not triggerFastProbe')

  // Good RTT samples strictly inside the 30s hold must keep path on relay
  let insideHoldSamples = 0
  while (env.clock.now() + KEEPALIVE_MS + 100 < demotedAt + 30_000) {
    await env.sample(40)
    insideHoldSamples += 1
    assert.equal(env.peerOf().path, 'relay', `must stay on relay during 30s hold (sample ${insideHoldSamples})`)
  }
  assert.ok(insideHoldSamples >= 5, `expected >= 5 samples inside 30s hold, got ${insideHoldSamples}`)

  // Cross demotedAt + 30s, then 2 good RTT samples promote back to lan
  while (env.clock.now() < demotedAt + 30_000) {
    await env.sample(40)
  }
  await env.sample(40)
  if (env.peerOf().path !== 'lan') await env.sample(40)
  assert.equal(env.peerOf().path, 'lan', 'must allow recovery once 30s cooldown expires')
})

test('Slice 1: arqProfileForPath sets p2p CUBIC/AIMD (512/64/32), lan fixed (512), and relay (1024/256/64)', () => {
  assert.equal(typeof arqProfileForPath, 'function', 'arqProfileForPath exported for profile contract')
  assert.deepEqual(arqProfileForPath('lan', 25), {
    windowSize: 512,
    rtoMs: 120,
    rtoMaxMs: 1000,
    pacing: false,
    reliableTransport: false,
  })
  assert.deepEqual(arqProfileForPath('relay', 80), {
    windowSize: 1024,
    initialWindowSize: 256,
    minWindowSize: 64,
    rtoMs: 3000,
    rtoMaxMs: 8000,
    pacing: false,
    reliableTransport: true,
  })
  assert.deepEqual(arqProfileForPath('p2p', null), {
    windowSize: 512,
    initialWindowSize: 64,
    minWindowSize: 32,
    rtoMs: 150,
    rtoMaxMs: 1000,
    pacing: true,
    reliableTransport: false,
  })
  assert.deepEqual(arqProfileForPath('p2p', 100), {
    windowSize: 512,
    initialWindowSize: 64,
    minWindowSize: 32,
    rtoMs: 250,
    rtoMaxMs: 1000,
    pacing: true,
    reliableTransport: false,
  })
})

test('Slice 1: onDirectLost arms relay hold and onDirectReady preserves cooldown', async (t) => {
  const env = await buildRttPair(t, { cap: 300 })
  await env.waitReady()
  await env.sample(50)
  await env.sample(50)
  assert.equal(env.peerOf().path, 'lan')

  // Drop all UDP traffic so keepalive times out -> demoteDirect (30s) then onDirectLost (deduplicated, stays at 30s)
  const dropStart = env.clock.now()
  env.gateB.dropAll = true
  await env.drain(14_000)
  await env.waitLost()
  assert.equal(env.peerOf().path, 'relay')

  // Restore UDP; onDirectReady fires while hold from this outage is active
  env.gateB.dropAll = false
  env.gateB.dropFirstPing = true
  env.logs.length = 0
  env.clock.advance(5_000)
  await env.waitReady()
  assert.equal(env.peerOf().path, 'relay', 'onDirectReady during active hold must stay relay')

  // Good RTT samples before hold expires must NOT promote (onDirectReady must not wipe peerRelayHoldUntil)
  while (env.clock.now() + KEEPALIVE_MS + 100 < dropStart + 2 * KEEPALIVE_MS + 29_000) {
    await env.sample(40)
    assert.equal(env.peerOf().path, 'relay', 'must stay relay until hold expires')
  }

  // Advance past 30s hold expiry, then 2 good samples promote back to lan
  while (env.clock.now() < dropStart + 2 * KEEPALIVE_MS + 32_000) {
    await env.sample(40)
  }
  if (env.peerOf().path !== 'lan') await env.sample(40)
  if (env.peerOf().path !== 'lan') await env.sample(40)
  assert.equal(env.peerOf().path, 'lan', 'must promote once 30s hold expires')
})

test('Slice 1: directCap() === 0 honors active peerRelayHoldUntil in onDirectReady and onRttSample', async (t) => {
  const env = await buildRttPair(t, { cap: 300 })
  await env.waitReady()
  await env.sample(50)
  await env.sample(50)
  assert.equal(env.peerOf().path, 'lan')

  // Induce demoteDirect -> 30s hold, then switch cap to 0 (unlimited)
  await env.sample(2000)
  await env.sample(2000)
  const demotedAt = env.clock.now()
  assert.equal(env.peerOf().path, 'relay')
  env.capRef.value = 0

  // Sample during active 30s hold must still stay on relay even though directCap() === 0
  await env.sample(40)
  assert.equal(env.peerOf().path, 'relay', 'cap=0 must still honor active peerRelayHoldUntil in onRttSample')

  // Trigger onDirectLost + onDirectReady while hold active and cap=0 -> must remain relay without double-escalating
  env.gateB.dropAll = true
  await env.drain(14_000)
  await env.waitLost()
  env.gateB.dropAll = false
  env.gateB.dropFirstPing = true
  env.logs.length = 0
  env.clock.advance(5_000)
  await env.waitReady()
  assert.equal(env.peerOf().path, 'relay', 'onDirectReady with cap=0 during hold must stay relay')

  // Samples while inside 30s hold stay relay; once 30s hold expires, cap=0 promotes immediately on next sample
  while (env.clock.now() + KEEPALIVE_MS + 100 < demotedAt + 29_000) {
    await env.sample(40)
    assert.equal(env.peerOf().path, 'relay', 'cap=0 must stay relay during active hold')
  }
  while (env.clock.now() < demotedAt + 31_000) {
    await env.sample(40)
  }
  if (env.peerOf().path !== 'lan') await env.sample(40)
  assert.equal(env.peerOf().path, 'lan', 'cap=0 promotes once 30s hold expires')
})

test('Slice 1: onEncryptedFrame triggers fast-probe when cap <= 0 after cooldown expires', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-fast-probe-cap0-'))
  const clock = manualClock()
  const logs = []
  const capRef = { value: 300 }
  const stateFileA = path.join(home, 'a-state.json')
  const socketA = await openUdp()
  const identityA = ensurePeerIdentity(stateFileA)
  const socketB = await openUdp()
  const gateB = makeGate(socketB)
  gateB.pongDelayMs = 2
  gateB.dropFirstPing = false
  const identityB = generatePeerIdentity()
  const gateway = await startRttGateway({
    peers: () => [{
      nodeId: identityB.nodeId,
      publicKeyHex: identityB.publicKeyHex,
      name: 'peer-B',
      lanEndpoints: [endpointOf(socketB)],
    }],
  })
  const engine = createPeerEngine({
    stateFile: stateFileA,
    identity: identityA,
    relayPool: {
      maxServers: () => 8,
      mountVirtual: (i) => ({ entryId: i.entryId, serverId: i.serverId, serverName: i.serverName, displayName: i.serverName }),
      unmountVirtual: () => true,
      updateVirtualName: () => true,
      reconnect: () => Promise.resolve(true),
    },
    relayHandler: () => undefined,
    relaySecret: () => 'test',
    serverName: () => 'node-A',
    udpSocket: socketA,
    udpProbe: null,
    clock,
    log: (line) => logs.push(line),
    directMaxRttMs: () => capRef.value,
    punch: {
      keepAliveMs: KEEPALIVE_MS,
      keepAliveLostFrames: 4,
      reprobeInitialDelaysMs: [5_000, 15_000],
      reprobeIntervalMs: 800,
      fastConfirmDelayMs: 50,
    },
  })
  const mgrB = new PeerPunchManager({
    networkId: NET_ID,
    identity: identityB,
    socket: gateB,
    clock,
    keepAliveMs: KEEPALIVE_MS,
    keepAliveLostFrames: 4,
    reprobeInitialDelaysMs: [5_000, 15_000],
    reprobeIntervalMs: 800,
  })
  await mgrB.ready()
  writePeerNetwork(stateFileA, {
    gatewayWsUrl: gateway.wsUrl,
    gatewayHttpOrigin: `http://127.0.0.1:${gateway.httpPort}`,
    networkId: NET_ID,
    joinedAt: 1,
  })
  t.after(async () => {
    const closingB = waitClose(socketB)
    const closingA = waitClose(socketA)
    mgrB.close()
    engine.stop()
    await closingB
    await closingA
    await gateway.close()
    fs.rmSync(home, { recursive: true, force: true })
  })
  engine.resumeFromState()
  mgrB.beginPunch({ peerNodeId: identityA.nodeId, peerPublicKeyHex: identityA.publicKeyHex, lanEndpoints: [] })
  const peerOf = () => engine.status().peers.find((p) => p.nodeId === identityB.nodeId)
  await waitFor(() => logs.some((l) => l.includes('direct ready')), 'ready')

  const waitTick = async (predicate, ms = 200) => {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      if (predicate()) return true
      await sleep(5)
    }
    return Boolean(predicate())
  }

  // Advance keepalives with real PONGs flowing so it promotes to lan
  for (let i = 0; i < 4 && peerOf()?.path !== 'lan'; i++) {
    clock.advance(KEEPALIVE_MS)
    await waitTick(() => peerOf()?.path === 'lan')
  }
  assert.equal(peerOf()?.path, 'lan', 'promoted to lan initially')

  // Drop PONGs for 2 keepalives (< 4 keepAliveLostFrames) -> demoteDirect (30s hold)
  gateB.dropPongs = true
  for (let i = 0; i < 3 && peerOf()?.path === 'lan'; i++) {
    clock.advance(KEEPALIVE_MS)
    await waitTick(() => peerOf()?.path !== 'lan')
  }
  assert.equal(peerOf()?.path, 'relay', 'demoted to relay via missed pings')
  gateB.dropPongs = false
  capRef.value = 0

  // Keep keepalives answered for 8 ticks (28s < 30s hold; next keepalive is at 31.5s)
  for (let i = 0; i < 8; i++) {
    clock.advance(KEEPALIVE_MS)
    await sleep(10)
  }
  assert.equal(peerOf()?.path, 'relay', 'cap=0 stays relay during 30s hold')
  // Advance 2.5s to 30.5s (past 30s hold, before 31.5s keepalive)
  clock.advance(2_500)
  assert.equal(peerOf()?.path, 'relay', 'still relay before ACK(0) fast-probe')

  let fastProbePing = false
  gateB.onPing = () => { fastProbePing = true }
  mgrB.frameSenderFor(identityA.nodeId)(PeerFrameType.ACK, 0, Buffer.alloc(0), 0)
  await waitFor(() => fastProbePing, 'onEncryptedFrame triggers fast-probe with cap=0 after cooldown', 500)
  gateB.onPing = null
  await waitFor(() => peerOf()?.path === 'lan', 'cap=0 promotes from fast-probe PONG', 500)
})

test('Slice 1: exponential backoff (30s -> 60s -> 120s -> 240s -> 300s) and 120s stable direct reset', async (t) => {
  const env = await buildRttPair(t, { cap: 300 })
  await env.waitReady()

  const induceDemoteAndMeasureHold = async (expectedHoldMs) => {
    // Promote to lan first
    while (env.peerOf().path !== 'lan') {
      await env.sample(40)
    }
    // Demote via sustained high RTT
    await env.sample(2000)
    await env.sample(2000)
    assert.equal(env.peerOf().path, 'relay')
    const demotedAt = env.clock.now()

    // Stay in relay right up to expectedHoldMs - KEEPALIVE_MS
    while (env.clock.now() + KEEPALIVE_MS + 100 < demotedAt + expectedHoldMs) {
      await env.sample(40)
      assert.equal(env.peerOf().path, 'relay', `must stay relay before ${expectedHoldMs}ms hold expires`)
    }

    // Cross expectedHoldMs and verify recovery
    while (env.clock.now() < demotedAt + expectedHoldMs) {
      await env.sample(40)
    }
    await env.sample(40)
    if (env.peerOf().path !== 'lan') await env.sample(40)
    assert.equal(env.peerOf().path, 'lan', `must recover after ${expectedHoldMs}ms hold`)
  }

  await induceDemoteAndMeasureHold(30_000)
  await induceDemoteAndMeasureHold(60_000)
  await induceDemoteAndMeasureHold(120_000)
  await induceDemoteAndMeasureHold(240_000)
  await induceDemoteAndMeasureHold(300_000)

  const promotedAt = env.clock.now()
  while (env.clock.now() - promotedAt < 125_000) {
    await env.sample(40)
  }
  assert.equal(env.peerOf().path, 'lan')
  await induceDemoteAndMeasureHold(30_000)
})

test('Slice 3: welcome forceRelay=true skips STUN & beginPunch and immediately enables relay; live network-updated toggles true/false', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-force-relay-'))
  const clock = manualClock()
  const logs = []
  const stateFileA = path.join(home, 'a-state.json')
  const socketA = await openUdp()
  const identityA = ensurePeerIdentity(stateFileA)
  const socketB = await openUdp()
  const gateB = makeGate(socketB)
  gateB.pongDelayMs = 2
  gateB.dropFirstPing = false
  const identityB = generatePeerIdentity()

  const stunSock = await openUdp()
  let stunPackets = 0
  stunSock.on('message', () => { stunPackets += 1 })

  let sendWelcomeForceRelay = true
  const wsSockets = []
  const server = http.createServer()
  server.on('upgrade', (req, socket) => {
    wsSockets.push(socket)
    socket.on('error', () => {})
    let buf = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      for (;;) {
        const parsed = readClientFrame(buf)
        if (parsed === null) break
        buf = parsed.rest
        if (parsed.opcode === 8) { socket.end(); return }
        if (parsed.opcode !== 1) continue
        let msg
        try { msg = JSON.parse(parsed.payload.toString('utf8')) } catch { continue }
        if (msg?.type === 'auth') {
          socket.write(wsFrame({
            type: 'welcome',
            status: 'authorized',
            maxPeers: 8,
            peerDirectMaxRttMs: 0,
            forceRelay: sendWelcomeForceRelay,
            ...(sendWelcomeForceRelay ? {} : { stun: { primaryPort: stunSock.address().port, altPort: null } }),
            peers: [{
              nodeId: identityB.nodeId,
              publicKeyHex: identityB.publicKeyHex,
              name: 'peer-B',
              lanEndpoints: sendWelcomeForceRelay ? [] : [endpointOf(socketB)],
              reflexiveEndpoint: null,
              connSeq: 1,
            }],
          }))
        }
      }
    })
    const accept = createHash('sha1').update(String(req.headers['sec-websocket-key']) + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write(Buffer.concat([
      Buffer.from(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`),
      wsFrame({ type: 'challenge', challengeHex: 'a1b2c3d4e5f60718' }),
    ]))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  const engine = createPeerEngine({
    stateFile: stateFileA,
    identity: identityA,
    relayPool: {
      maxServers: () => 8,
      mountVirtual: (i) => ({ entryId: i.entryId, serverId: i.serverId, serverName: i.serverName, displayName: i.serverName }),
      unmountVirtual: () => true,
      updateVirtualName: () => true,
      reconnect: () => Promise.resolve(true),
    },
    relayHandler: () => undefined,
    relaySecret: () => 'test',
    serverName: () => 'node-A',
    udpSocket: socketA,
    stunProbeTimeoutMs: 50,
    clock,
    log: (line) => logs.push(line),
    punch: {
      keepAliveMs: KEEPALIVE_MS,
      keepAliveLostFrames: 3,
      reprobeInitialDelaysMs: [5_000, 15_000],
      reprobeIntervalMs: 800,
      fastConfirmDelayMs: 0,
    },
  })
  const mgrB = new PeerPunchManager({
    networkId: NET_ID,
    identity: identityB,
    socket: gateB,
    clock,
    keepAliveMs: KEEPALIVE_MS,
    keepAliveLostFrames: 3,
    reprobeInitialDelaysMs: [5_000, 15_000],
    reprobeIntervalMs: 800,
  })
  await mgrB.ready()
  writePeerNetwork(stateFileA, {
    gatewayWsUrl: `ws://127.0.0.1:${port}`,
    gatewayHttpOrigin: `http://127.0.0.1:${port}`,
    networkId: NET_ID,
    joinedAt: 1,
  })
  t.after(async () => {
    const closingB = waitClose(socketB)
    const closingA = waitClose(socketA)
    const closingStun = waitClose(stunSock)
    mgrB.close()
    engine.stop()
    try { stunSock.close() } catch {}
    for (const s of wsSockets) s.destroy()
    server.closeAllConnections?.()
    await Promise.all([
      closingB,
      closingA,
      closingStun,
      new Promise((resolve) => server.close(resolve)),
    ])
    fs.rmSync(home, { recursive: true, force: true })
  })

  engine.resumeFromState()
  await waitFor(() => engine.status().gatewayState === 'authorized', 'authorized with forceRelay=true')
  assert.equal(engine.status().forceRelay, true)
  assert.equal(engine.status().peers[0]?.path, 'relay')
  assert.equal(stunPackets, 0, 'forceRelay=true must skip STUN probe')
  assert.equal(logs.some((l) => l.includes('beginPunch(')), false, 'forceRelay=true must skip beginPunch')

  for (const s of wsSockets) {
    s.write(wsFrame({
      type: 'punch-coordinate',
      peerNodeId: identityB.nodeId,
      publicKeyHex: identityB.publicKeyHex,
      lanEndpoints: [endpointOf(socketB)],
      reflexiveEndpoint: null,
      connSeq: 1,
    }))
  }
  await sleep(30)
  assert.equal(logs.some((l) => l.includes('beginPunch(')), false, 'punch-coordinate suppressed during forceRelay=true')
  assert.equal(engine.status().peers[0]?.path, 'relay')

  mgrB.beginPunch({ peerNodeId: identityA.nodeId, peerPublicKeyHex: identityA.publicKeyHex, lanEndpoints: [] })
  for (const s of wsSockets) {
    s.write(wsFrame({
      type: 'network-updated',
      networkId: NET_ID,
      maxPeers: 8,
      peerDirectMaxRttMs: 0,
      forceRelay: false,
      stun: { primaryPort: stunSock.address().port, altPort: null },
    }))
  }
  await waitFor(() => engine.status().forceRelay === false, 'forceRelay flipped to false')
  await waitFor(() => stunPackets >= 1, 'STUN probe triggered after forceRelay=false')
  for (const s of wsSockets) {
    s.write(wsFrame({
      type: 'punch-coordinate',
      peerNodeId: identityB.nodeId,
      publicKeyHex: identityB.publicKeyHex,
      lanEndpoints: [endpointOf(socketB)],
      reflexiveEndpoint: null,
      connSeq: 1,
    }))
  }
  await waitFor(() => logs.some((l) => l.includes('beginPunch(')), 'beginPunch triggered after forceRelay=false')
  await waitFor(() => engine.status().peers[0]?.path === 'lan', 'promoted to direct lan after forceRelay=false')

  logs.length = 0
  for (const s of wsSockets) {
    s.write(wsFrame({
      type: 'network-updated',
      networkId: NET_ID,
      maxPeers: 8,
      peerDirectMaxRttMs: 0,
      forceRelay: true,
    }))
  }
  await waitFor(() => engine.status().forceRelay === true && engine.status().peers[0]?.path === 'relay', 'switched immediately to relay on forceRelay=true')
  assert.equal(engine.status().peers[0]?.directDemoted, false)

  for (const s of wsSockets) {
    s.write(wsFrame({
      type: 'punch-coordinate',
      peerNodeId: identityB.nodeId,
      publicKeyHex: identityB.publicKeyHex,
      lanEndpoints: [endpointOf(socketB)],
      reflexiveEndpoint: null,
      connSeq: 1,
    }))
  }
  await sleep(30)
  assert.equal(engine.status().peers[0]?.path, 'relay')

  logs.length = 0
  const stunBefore = stunPackets
  mgrB.beginPunch({ peerNodeId: identityA.nodeId, peerPublicKeyHex: identityA.publicKeyHex, lanEndpoints: [] })
  for (const s of wsSockets) {
    s.write(wsFrame({
      type: 'network-updated',
      networkId: NET_ID,
      forceRelay: false,
      stun: { primaryPort: stunSock.address().port, altPort: null },
    }))
  }
  await waitFor(() => stunPackets > stunBefore, 'STUN re-probed on second forceRelay=false')
  await waitFor(() => logs.some((l) => l.includes('beginPunch(')), 'beginPunch triggered directly from cached endpoints')
  await waitFor(() => engine.status().peers[0]?.path === 'lan', 're-promoted to direct lan')
})

test('Slice 4: parsePeerTuning sanitizes bounds/cross-field invariants and welcome/network-updated.peerTuning apply live', async (t) => {
  assert.deepEqual(parsePeerTuning(undefined), DEFAULT_PEER_TUNING)
  const sanitized = parsePeerTuning({
    p2pWindowMax: 64,
    p2pWindowInitial: 100, // > p2pWindowMax -> clamped to 64
    p2pWindowMin: 80, // > p2pWindowInitial -> clamped to 64 (and 8..64 -> 64)
    relayWindowMax: 90,
    relayWindowInitial: 200, // > relayWindowMax -> clamped to 90
    relayHoldBaseMs: 80_000,
    relayHoldMaxMs: 50_000, // < relayHoldBaseMs -> clamped to 80_000
    directPromoteRatio: 0.755, // rounded 2 decimals -> 0.76
    sackCoalesceFrames: 'bad', // invalid type -> default 6
  })
  assert.equal(sanitized.p2pWindowMax, 64)
  assert.equal(sanitized.p2pWindowInitial, 64)
  assert.equal(sanitized.p2pWindowMin, 64)
  assert.equal(sanitized.relayWindowMax, 90)
  assert.equal(sanitized.relayWindowInitial, 90)
  assert.equal(sanitized.relayHoldBaseMs, 80_000)
  assert.equal(sanitized.relayHoldMaxMs, 80_000)
  assert.equal(sanitized.directPromoteRatio, 0.76)
  assert.equal(sanitized.sackCoalesceFrames, DEFAULT_PEER_TUNING.sackCoalesceFrames)

  const customProfile = arqProfileForPath('p2p', 50, {
    ...DEFAULT_PEER_TUNING,
    p2pWindowMax: 200,
    p2pWindowInitial: 48,
    p2pWindowMin: 24,
  })
  assert.deepEqual(customProfile, {
    windowSize: 200,
    initialWindowSize: 48,
    minWindowSize: 24,
    rtoMs: 150,
    rtoMaxMs: 1000,
    pacing: true,
    reliableTransport: false,
  })

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-peer-tuning-'))
  const clock = manualClock()
  const stateFileA = path.join(home, 'a-state.json')
  const socketA = await openUdp()
  const identityA = ensurePeerIdentity(stateFileA)
  const socketB = await openUdp()
  const gateB = makeGate(socketB)
  gateB.pongDelayMs = 60
  gateB.dropFirstPing = false
  const identityB = generatePeerIdentity()
  const mgrB = new PeerPunchManager({
    networkId: NET_ID,
    identity: identityB,
    socket: socketB,
    clock,
    onDirectReady: () => {},
    onPunchFallback: () => {},
    onDirectLost: () => {},
  })
  await mgrB.ready()
  const wsSockets = []
  const server = http.createServer()
  server.on('upgrade', (req, socket) => {
    wsSockets.push(socket)
    socket.on('error', () => {})
    let buf = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      for (;;) {
        const parsed = readClientFrame(buf)
        if (parsed === null) break
        buf = parsed.rest
        if (parsed.opcode === 8) { socket.end(); return }
        if (parsed.opcode !== 1) continue
        let msg
        try { msg = JSON.parse(parsed.payload.toString('utf8')) } catch { continue }
        if (msg?.type === 'auth') {
          socket.write(wsFrame({
            type: 'welcome',
            status: 'authorized',
            connSeq: 1,
            maxPeers: 8,
            peerDirectMaxRttMs: 100,
            peerTuning: {
              ...DEFAULT_PEER_TUNING,
              directPromoteStreak: 3,
              directPromoteRatio: 0.5,
              relayHoldBaseMs: 10_000,
              relayHoldMaxMs: 30_000,
            },
            peers: [{
              nodeId: identityB.nodeId,
              publicKeyHex: identityB.publicKeyHex,
              name: 'peer-b',
              lanEndpoints: [endpointOf(socketB)],
              reflexiveEndpoint: null,
              connSeq: 1,
            }],
          }))
          mgrB.beginPunch({
            peerNodeId: identityA.nodeId,
            peerPublicKeyHex: identityA.publicKeyHex,
            lanEndpoints: [endpointOf(socketA)],
          })
        }
      }
    })
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(Buffer.concat([
      Buffer.from(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`),
      wsFrame({ type: 'challenge', challengeHex: randomHex(32) }),
    ]))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const pool = createRelayPool({ maxServers: 4, log: () => {} })
  const engine = createPeerEngine({
    stateFile: stateFileA,
    identity: identityA,
    relayPool: pool,
    relayHandler: () => undefined,
    relaySecret: () => 'sec',
    serverName: () => 'A',
    udpSocket: socketA,
    udpProbe: null,
    clock,
    punch: { keepAliveMs: KEEPALIVE_MS, fastConfirmDelayMs: 0, pingRetryDelayMs: 0 },
  })
  t.after(async () => {
    engine.stop()
    mgrB.close()
    for (const s of wsSockets) s.destroy()
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
    try { socketA.close() } catch {}
    try { socketB.close() } catch {}
    fs.rmSync(home, { recursive: true, force: true })
  })

  writePeerNetwork(stateFileA, {
    networkId: NET_ID,
    gatewayWsUrl: `ws://127.0.0.1:${port}`,
    gatewayHttpOrigin: `http://127.0.0.1:${port}`,
    joinKey: 'jk',
    joinedAt: 1,
  })
  engine.resumeFromState()
  await waitFor(() => engine.status().gatewayState === 'authorized', 'authorized with welcome.peerTuning')
  assert.equal(engine.status().peerTuning.directPromoteStreak, 3)
  assert.equal(engine.status().peerTuning.directPromoteRatio, 0.5)
  assert.equal(engine.status().peerTuning.relayHoldBaseMs, 10_000)

  // With cap=100 & directPromoteRatio=0.5, threshold is 50ms: 60ms RTT samples must stay relay
  await waitFor(() => engine.status().peers[0]?.directRttMs !== null, 'first RTT sample recorded')
  clock.advance(KEEPALIVE_MS)
  await sleep(10)
  assert.equal(engine.status().peers[0]?.path, 'relay', '60ms RTT stays relay under directPromoteRatio=0.5')

  // Live network-updated.peerTuning updates ratio=0.85 & streak=1 -> next sample promotes to lan!
  for (const s of wsSockets) {
    s.write(wsFrame({
      type: 'network-updated',
      networkId: NET_ID,
      peerTuning: {
        ...DEFAULT_PEER_TUNING,
        directPromoteStreak: 1,
        directPromoteRatio: 0.85,
        sackCoalesceFrames: 2,
      },
    }))
  }
  await waitFor(
    () => engine.status().peerTuning.directPromoteStreak === 1 && engine.status().peerTuning.sackCoalesceFrames === 2,
    'live network-updated.peerTuning applied',
  )
  assert.equal(engine.status().peerTuning.directPromoteRatio, 0.85)
  clock.advance(KEEPALIVE_MS)
  await waitFor(() => engine.status().peers[0]?.path === 'lan', 'promotes to lan once directPromoteRatio=0.85 & streak=1')
})

test('Perf: over-cap keepalive RTT samples during active ARQ transfer do not trigger false rtt-cap demotion', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-peer-busy-rtt-'))
  const clock = manualClock()
  const logs = []
  const socketA = await openUdp()
  const pongDelay = { ms: 20 }
  const fakeA = makeGate(socketA)
  fakeA.pongDelayMs = 0
  fakeA.dropFirstPing = false
  let lastPingAt = -1
  let pongCount = 0
  const sniffA = {
    send: (...args) => {
      const buf = args[0]
      if (Buffer.isBuffer(buf) && buf.length >= 4 && buf[3] === PeerFrameType.PING) lastPingAt = clock.now()
      return fakeA.send(...args)
    },
    on(ev, fn) {
      if (ev !== 'message') return fakeA.on(ev, fn)
      return fakeA.on('message', (buf, rinfo) => {
        if (buf.length >= 4 && buf[3] === PeerFrameType.PONG) pongCount += 1
        fn(buf, rinfo)
      })
    },
    once: (...a) => fakeA.once(...a),
    removeListener: (...a) => fakeA.removeListener(...a),
    address: () => fakeA.address(),
    unref: () => fakeA.unref(),
    ref: () => fakeA.ref(),
    bind: (...a) => fakeA.bind(...a),
    close: () => fakeA.close(),
  }
  const identityA = ensurePeerIdentity(path.join(home, 'a-state.json'))
  const socketB = await openUdp()
  const gateB = makeGate(socketB)
  gateB.dropFirstPing = false
  gateB.pongDelayMs = 20
  const identityB = generatePeerIdentity()
  const gateway = await startRttGateway({
    rttCap: 100,
    peers: () => [{
      nodeId: identityB.nodeId,
      publicKeyHex: identityB.publicKeyHex,
      name: 'peer-B',
      lanEndpoints: [endpointOf(socketB)],
    }],
  })
  let mountedFetch = null
  const engine = createPeerEngine({
    stateFile: path.join(home, 'a-state.json'),
    identity: identityA,
    relayPool: {
      maxServers: () => 8,
      mountVirtual: (input) => {
        mountedFetch = input.fetchImpl
        return { entryId: input.entryId, serverId: input.serverId, serverName: input.serverName, displayName: input.serverName }
      },
      unmountVirtual: () => true,
      updateVirtualName: () => true,
      reconnect: () => Promise.resolve(true),
    },
    relayHandler: () => undefined,
    relaySecret: () => 'test',
    serverName: () => 'node-A',
    udpSocket: sniffA,
    udpProbe: null,
    clock,
    log: (line) => logs.push(line),
    punch: { keepAliveMs: 1000, keepAliveLostFrames: 10, fastConfirmDelayMs: 0, pingRetryDelayMs: 0 },
  })
  const mgrB = new PeerPunchManager({
    networkId: NET_ID,
    identity: identityB,
    socket: gateB,
    clock,
    keepAliveMs: 1000,
    keepAliveLostFrames: 10,
  })
  await mgrB.ready()
  writePeerNetwork(path.join(home, 'a-state.json'), {
    gatewayWsUrl: gateway.wsUrl,
    gatewayHttpOrigin: `http://127.0.0.1:${gateway.httpPort}`,
    networkId: NET_ID,
    joinedAt: 1,
  })
  t.after(async () => {
    const cB = waitClose(socketB)
    const cA = waitClose(socketA)
    mgrB.close()
    engine.stop()
    await cB
    await cA
    await gateway.close()
    fs.rmSync(home, { recursive: true, force: true })
  })
  engine.resumeFromState()
  mgrB.beginPunch({ peerNodeId: identityA.nodeId, peerPublicKeyHex: identityA.publicKeyHex, lanEndpoints: [] })
  await waitFor(() => logs.some((l) => l.includes('direct ready')) && mountedFetch !== null, 'direct ready & mounted')

  const emitSample = async (rtt) => {
    gateB.pongDelayMs = rtt
    const prevPings = lastPingAt
    const prevPongs = pongCount
    clock.advanceUntil(() => lastPingAt !== prevPings, 2500)
    await waitFor(() => pongCount > prevPongs, 'pong received', 1000)
  }

  // Establish direct lan path at 20ms (< 100ms cap)
  await emitSample(20)
  await emitSample(20)
  await waitFor(() => engine.status().peers[0]?.path === 'lan', 'promoted to lan')

  // Start an in-flight ARQ write (unacked by bare PeerPunchManager) -> active traffic!
  const inflightPromise = mountedFetch('http://peer.local/upload', { method: 'POST', body: Buffer.alloc(4096, 0x41) })
  inflightPromise.catch(() => {})
  await sleep(10)

  // Over-cap queueing spikes (500ms > 100ms) while ARQ has active traffic must NOT demote to relay!
  await emitSample(500)
  await emitSample(500)
  assert.equal(engine.status().peers[0]?.path, 'lan', 'must stay on direct path while ARQ traffic is active')
  assert.ok(!logs.some((l) => l.includes('over cap')), 'must not log rtt-cap demotion while transfer is active')
})

test('Perf: encrypted UDP ACK(0) promotion beacon clears peer-relay hold after 2s so peers do not deadlock out of phase', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-peer-hold-sync-'))
  const clock = manualClock(Date.now())
  const logs = []
  const stateFileA = path.join(home, 'a-state.json')
  const identityA = ensurePeerIdentity(stateFileA)
  const identityB = generatePeerIdentity()
  const rawSocketA = await openUdp()
  let pongs = 0
  rawSocketA.on('message', (packet) => {
    if (packet[3] === PeerFrameType.PONG) pongs += 1
  })
  const natSocketA = makeP2pNatSocket(rawSocketA, clock)
  const socketB = await openUdp()
  const gateB = makeGate(socketB)
  gateB.dropFirstPing = false
  gateB.pongDelayMs = 5

  const wsSockets = []
  let onBinaryFromEngine = null
  const server = http.createServer()
  server.on('upgrade', (req, socket) => {
    wsSockets.push(socket)
    socket.on('error', () => {})
    let buf = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      for (;;) {
        const parsed = readClientFrame(buf)
        if (!parsed) break
        buf = parsed.rest
        if (parsed.opcode === 8) { socket.end(); return }
        if (parsed.opcode === 2) { onBinaryFromEngine?.(Buffer.from(parsed.payload)); continue }
        if (parsed.opcode !== 1) continue
        let msg
        try { msg = JSON.parse(parsed.payload.toString('utf8')) } catch { continue }
        if (msg?.type === 'auth') {
          socket.write(wsFrame({
            type: 'welcome', status: 'authorized', connSeq: 1, maxPeers: 8, directMaxRttMs: 300,
            peers: [{
              nodeId: identityB.nodeId,
              publicKeyHex: identityB.publicKeyHex,
              name: 'peer-B',
              lanEndpoints: [`203.0.113.2:${socketB.address().port}`],
              reflexiveEndpoint: null,
              connSeq: 1,
            }],
          }))
        }
      }
    })
    const accept = createHash('sha1').update(String(req.headers['sec-websocket-key']) + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write(Buffer.concat([
      Buffer.from(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`),
      wsFrame({ type: 'challenge', challengeHex: 'a1b2c3d4e5f60718' }),
    ]))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  const sendWsBinaryToEngine = (bytes) => {
    const payload = Buffer.from(bytes)
    const hdr = payload.length < 126
      ? Buffer.from([0x82, payload.length])
      : Buffer.from([0x82, 126, (payload.length >> 8) & 0xff, payload.length & 0xff])
    for (const s of wsSockets) if (!s.destroyed) s.write(Buffer.concat([hdr, payload]))
  }

  let muxB = null
  onBinaryFromEngine = (bytes) => muxB?.handleGatewayFrame(bytes)
  muxB = new PeerMux({
    networkId: NET_ID,
    identity: identityB,
    clock,
    sendGatewayBinary: (bytes) => sendWsBinaryToEngine(bytes),
    relayHandler: () => async (_req, res) => res.end('ok'),
    relaySecret: () => 'test',
  })
  muxB.ensureSession(identityA.nodeId, identityA.publicKeyHex, 'node-A')

  const mgrB = new PeerPunchManager({
    networkId: NET_ID,
    identity: identityB,
    socket: gateB,
    clock,
    keepAliveMs: KEEPALIVE_MS,
    keepAliveLostFrames: 5,
    onEncryptedFrame: (header, plaintext) => muxB.handleOpenedFrame(header, plaintext),
  })
  await mgrB.ready()

  const engine = createPeerEngine({
    stateFile: stateFileA,
    identity: identityA,
    relayPool: {
      maxServers: () => 8,
      mountVirtual: (input) => ({ entryId: input.entryId, serverId: input.serverId, serverName: input.serverName, displayName: input.serverName }),
      unmountVirtual: () => true,
      updateVirtualName: () => true,
      reconnect: () => Promise.resolve(true),
    },
    relayHandler: () => undefined,
    relaySecret: () => 'test',
    serverName: () => 'node-A',
    udpSocket: natSocketA,
    udpProbe: null,
    clock,
    log: (line) => logs.push(line),
    punch: { keepAliveMs: KEEPALIVE_MS, keepAliveLostFrames: 5, fastConfirmDelayMs: 100, pingRetryDelayMs: 0 },
  })
  writePeerNetwork(stateFileA, {
    gatewayWsUrl: `ws://127.0.0.1:${port}`,
    gatewayHttpOrigin: `http://127.0.0.1:${port}`,
    networkId: NET_ID,
    joinedAt: 1,
  })
  t.after(async () => {
    mgrB.close(); muxB.close(); engine.stop()
    for (const s of wsSockets) s.destroy()
    await new Promise((resolve) => server.close(resolve))
    fs.rmSync(home, { recursive: true, force: true })
  })

  mgrB.beginPunch({ peerNodeId: identityA.nodeId, peerPublicKeyHex: identityA.publicKeyHex, lanEndpoints: [] })
  engine.resumeFromState()
  await waitFor(() => logs.some((l) => l.includes('direct ready')) && mgrB.peerState(identityA.nodeId)?.state === 'direct', 'direct ready')
  // Allow the handshake retry first, then wait for a sample to arm the follow-up.
  clock.advance(100)
  await waitFor(() => engine.status().peers[0]?.directRttMs != null, 'first direct RTT recorded')
  clock.advance(100)
  await waitFor(() => engine.status().peers[0]?.path === 'p2p', 'promoted to p2p')
  muxB.enableRelayPath(identityA.nodeId)
  await waitFor(() => muxB.sessions.get(identityA.nodeId)?.ciphers !== null, 'muxB WS ciphers ready')
  muxB.setDirectPath(identityA.nodeId, mgrB.frameSenderFor(identityA.nodeId))
  // Let the real socket finish each exchange before advancing the virtual clock.
  for (let tick = 0; tick < 2; tick++) {
    const before = pongs
    clock.advance(KEEPALIVE_MS)
    await waitFor(() => pongs > before, 'keepalive PONG received')
  }

  // B demotes to relay via WS PING(0) -> A gets peer-relay demotion with 30s hold.
  muxB.setRelayPath(identityA.nodeId)
  await waitFor(() => engine.status().peers[0]?.path === 'relay' && engine.status().peers[0]?.directDemoteReason === 'peer-relay', 'peer-relay demoted')

  // Advance 2500ms (< 30s hold) and send B's UDP ACK(0) promotion beacon -> A clears peer-relay hold & re-promotes.
  clock.advance(2_500)
  const beforeBeacon = pongs
  muxB.setDirectPath(identityA.nodeId, mgrB.frameSenderFor(identityA.nodeId))
  mgrB.frameSenderFor(identityA.nodeId)(PeerFrameType.ACK, 0, Buffer.alloc(0), 0)
  await waitFor(() => pongs > beforeBeacon, 'promotion probe PONG received')
  clock.advance(100)
  await waitFor(() => engine.status().peers[0]?.path === 'p2p', 'peer-relay hold cleared by ACK(0) so both re-promote together')
})

test('transient offline peers: peer-left/peer-paused track offlinePeers, peer-joined clears, disable/leave/revoked flush permanently', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-offline-peers-'))
  const stateFile = path.join(home, 'state.json')
  const identity = ensurePeerIdentity(stateFile)
  const peerA = { ...generatePeerIdentity(), name: 'peer-A', lanEndpoints: [] }
  const peerB = { ...generatePeerIdentity(), name: 'peer-B', lanEndpoints: [] }
  const peerPinnedOnly = { ...generatePeerIdentity(), name: 'peer-Pinned', lanEndpoints: [] }
  const sockets = new Set()
  let upstream
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"ok":true}')
  })
  server.on('connection', (socket) => { sockets.add(socket); socket.on('error', () => {}) })
  server.on('upgrade', (req, socket) => {
    upstream = socket
    let buf = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      for (;;) {
        const parsed = readClientFrame(buf)
        if (!parsed) break
        buf = parsed.rest
        if (parsed.opcode === 8) { socket.end(Buffer.from([0x88, 0])); return }
      }
    })
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    socket.write(wsFrame({
      type: 'welcome',
      status: 'authorized',
      maxPeers: 8,
      peers: [
        { nodeId: peerA.nodeId, publicKeyHex: peerA.publicKeyHex, name: peerA.name, lanEndpoints: [] },
        { nodeId: peerB.nodeId, publicKeyHex: peerB.publicKeyHex, name: peerB.name, lanEndpoints: [] },
      ],
    }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `127.0.0.1:${server.address().port}`
  writePeerNetwork(stateFile, { gatewayWsUrl: `ws://${origin}`, gatewayHttpOrigin: `http://${origin}`, networkId: NET_ID, joinedAt: 1 })

  // Seed an extra TOFU-pinned peer to verify pinnedPeers inclusion when joined vs excluded when disabled/revoked.
  const { verifyOrPinPeerKey } = await import('../lib/state-store.js')
  verifyOrPinPeerKey(stateFile, peerPinnedOnly.nodeId, peerPinnedOnly.publicKeyHex)

  const poolEvents = []
  const pool = createRelayPool({
    stateFile,
    skipPersistedServers: true,
    computeOwnFingerprints: () => ({}),
    createClient: () => ({ state: 'online', subscribe: () => () => {}, connect: async () => {}, stop() {} }),
    onServerRemoved: (ev) => poolEvents.push(ev),
  })
  const engine = createPeerEngine({
    stateFile,
    identity,
    relayPool: pool,
    relayHandler: () => undefined,
    relaySecret: () => 'test-only',
    serverName: () => 'self-node',
    udpProbe: null,
    clock: recordingClock(),
  })
  t.after(async () => {
    engine.stop()
    pool.stop()
    for (const s of sockets) s.destroy()
    await new Promise((resolve) => server.close(resolve))
    fs.rmSync(home, { recursive: true, force: true })
  })

  // Before resumeFromState(), gatewayState is 'unconfigured' -> offlinePeers returns [].
  assert.deepEqual(engine.offlinePeers(), [])

  engine.resumeFromState()
  await waitFor(() => engine.status().gatewayState === 'authorized', 'authorized')
  assert.deepEqual(engine.offlinePeers(), [{ nodeId: peerPinnedOnly.nodeId, name: '' }])

  // peer-left -> transient unmount & offlinePeers includes peerA with its last name.
  upstream.write(wsFrame({ type: 'peer-left', nodeId: peerA.nodeId }))
  await waitFor(() => engine.status().peers.length === 1, 'peerA left')
  assert.deepEqual(poolEvents.at(-1), { entryId: peerA.nodeId, serverId: peerA.nodeId, reason: 'virtual-offline' })
  assert.deepEqual(engine.offlinePeers(), [
    { nodeId: peerA.nodeId, name: 'peer-A' },
    { nodeId: peerPinnedOnly.nodeId, name: '' },
  ])

  // peer-paused -> transient unmount & offlinePeers includes peerB too.
  upstream.write(wsFrame({ type: 'peer-paused', nodeId: peerB.nodeId }))
  await waitFor(() => engine.status().peers.length === 0, 'peerB paused')
  assert.deepEqual(poolEvents.at(-1), { entryId: peerB.nodeId, serverId: peerB.nodeId, reason: 'virtual-offline' })
  assert.equal(engine.offlinePeers().some((p) => p.nodeId === peerB.nodeId && p.name === 'peer-B'), true)

  // peer-joined brings peerA back and clears it from offlinePeers.
  upstream.write(wsFrame({
    type: 'peer-joined',
    nodeId: peerA.nodeId,
    publicKeyHex: peerA.publicKeyHex,
    name: 'peer-A',
    lanEndpoints: [],
  }))
  await waitFor(() => engine.status().peers.length === 1, 'peerA rejoined')
  assert.equal(engine.offlinePeers().some((p) => p.nodeId === peerA.nodeId), false)

  // setNodeDisabled(peerPinnedOnly, true) excludes pinned peer from offlinePeers.
  engine.setNodeDisabled(peerPinnedOnly.nodeId, true)
  assert.equal(engine.offlinePeers().some((p) => p.nodeId === peerPinnedOnly.nodeId), false)

  // setNodeDisabled on an already-offline peerB emits permanent 'virtual' removal and removes from offlinePeers.
  engine.setNodeDisabled(peerB.nodeId, true)
  assert.deepEqual(poolEvents.at(-1), { entryId: peerB.nodeId, serverId: peerB.nodeId, reason: 'virtual' })
  assert.equal(engine.offlinePeers().some((p) => p.nodeId === peerB.nodeId), false)

  // leaveNetwork() flushes remaining mounted peers permanently and clears offlinePeers (state unconfigured).
  await engine.leaveNetwork()
  assert.equal(poolEvents.at(-1).reason, 'virtual')
  assert.deepEqual(engine.offlinePeers(), [])
})

test('quota pause, auto-resume, relay-quota-status, and legacy paused deny preserve credentials and reconnect', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-quota-pause-'))
  const stateFile = path.join(home, 'state.json')
  const identity = ensurePeerIdentity(stateFile)
  const sockets = new Set()
  let upstream
  let nextWelcome = { type: 'welcome', status: 'authorized', maxPeers: 8, relayQuotaExhausted: true, peers: [] }
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"ok":true}')
  })
  server.on('connection', (socket) => { sockets.add(socket); socket.on('error', () => {}) })
  server.on('upgrade', (req, socket) => {
    upstream = socket
    let buf = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk])
      for (;;) {
        const parsed = readClientFrame(buf)
        if (!parsed) break
        buf = parsed.rest
        if (parsed.opcode === 8) { socket.end(Buffer.from([0x88, 0])); return }
      }
    })
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    socket.write(wsFrame(nextWelcome))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `127.0.0.1:${server.address().port}`
  writePeerNetwork(stateFile, { gatewayWsUrl: `ws://${origin}`, gatewayHttpOrigin: `http://${origin}`, networkId: NET_ID, joinedAt: 1, everAdmitted: true })

  const pool = createRelayPool({
    stateFile,
    skipPersistedServers: true,
    computeOwnFingerprints: () => ({}),
    createClient: () => ({ state: 'online', subscribe: () => () => {}, connect: async () => {}, stop() {} }),
  })
  const engine = createPeerEngine({
    stateFile,
    identity,
    relayPool: pool,
    relayHandler: () => undefined,
    relaySecret: () => 'test-only',
    serverName: () => 'self-node',
    udpProbe: null,
    clock: recordingClock(),
  })
  t.after(async () => {
    engine.stop()
    pool.stop()
    for (const s of sockets) s.destroy()
    await new Promise((resolve) => server.close(resolve))
    fs.rmSync(home, { recursive: true, force: true })
  })

  engine.resumeFromState()
  await waitFor(() => engine.status().gatewayState === 'authorized', 'initial authorized')
  assert.equal(engine.status().relayQuotaExhausted, true)
  assert.equal(engine.status().relayQuotaState, undefined)

  const quotaState = {
    level: 'warning',
    pct: 82,
    usedBytes: 8200,
    baseQuotaBytes: 10000,
    packRemainingBytes: 0,
    softThrottled: false,
    hardStopped: false,
  }
  upstream.write(wsFrame({ type: 'relay-quota-status', exhausted: false, quotaState }))
  await waitFor(() => engine.status().relayQuotaState?.level === 'warning', 'warning quota state stored')
  assert.equal(engine.status().relayQuotaExhausted, undefined)
  upstream.write(wsFrame({
    type: 'relay-quota-status',
    exhausted: false,
    quotaState: { ...quotaState, level: 'exhausted', pct: 100, softThrottled: true, hardStopped: false, softThrottleRateKbps: 128 },
  }))
  await waitFor(() => engine.status().relayQuotaState?.softThrottled === true, 'soft throttle stored')
  assert.equal(engine.status().relayQuotaExhausted, undefined, 'soft throttle keeps relay available')
  upstream.write(wsFrame({
    type: 'relay-quota-status',
    exhausted: true,
    quotaState: { ...quotaState, level: 'exhausted', pct: 104, hardStopped: true },
  }))
  await waitFor(() => engine.status().relayQuotaExhausted === true, 'hard stop exhausted')
  assert.equal(engine.status().relayQuotaState.hardStopped, true)
  upstream.write(wsFrame({ type: 'auth-ok', relayQuotaExhausted: false, quotaState: { ...quotaState, level: 'ok', pct: 0, usedBytes: 0 } }))
  await waitFor(() => engine.status().relayQuotaState === undefined && engine.status().relayQuotaExhausted === undefined, 'level ok clears quota')

  // Live relay-quota-status clears and sets legacy relayQuotaExhausted.
  upstream.write(wsFrame({ type: 'relay-quota-status', exhausted: false }))
  await waitFor(() => engine.status().relayQuotaExhausted !== true, 'quota cleared')
  upstream.write(wsFrame({ type: 'relay-quota-status', exhausted: true }))
  await waitFor(() => engine.status().relayQuotaExhausted === true, 'quota set')
  assert.equal(engine.status().relayQuotaState, undefined)

  // Gateway pushes pauseReason:'quota' keeping connection held and preserving peerNetwork credentials.
  upstream.write(wsFrame({ type: 'paused', pauseReason: 'quota' }))
  await waitFor(() => engine.status().gatewayState === 'paused', 'paused by quota')
  assert.equal(engine.status().pauseReason, 'quota')
  assert.equal(engine.status().relayQuotaExhausted, undefined)
  assert.equal(engine.status().relayQuotaState, undefined)
  assert.ok(readPeerNetwork(stateFile), 'peerNetwork credentials preserved on quota pause')

  // Renewal auto-resumes in place via welcome authorized.
  upstream.write(wsFrame({ type: 'welcome', status: 'authorized', maxPeers: 8, relayQuotaExhausted: false, quotaState: { ...quotaState, level: 'critical', pct: 96 }, peers: [] }))
  await waitFor(() => engine.status().gatewayState === 'authorized', 'auto-resumed')
  assert.equal(engine.status().pauseReason, undefined)
  assert.equal(engine.status().relayQuotaState?.level, 'critical')

  // Legacy denied containing 'paused' + 'quota' preserves credentials and reprobePunch() reconnects cleanly.
  upstream.write(wsFrame({ type: 'denied', reason: 'network paused: owner quota suspended' }))
  await waitFor(() => engine.status().gatewayState === 'paused', 'denied quota paused')
  assert.equal(engine.status().pauseReason, 'quota')
  assert.equal(engine.status().relayQuotaState, undefined)
  assert.ok(readPeerNetwork(stateFile), 'peerNetwork credentials preserved on quota paused deny')

  nextWelcome = { type: 'welcome', status: 'authorized', maxPeers: 8, relayQuotaExhausted: false, peers: [] }
  engine.reprobePunch()
  await waitFor(() => engine.status().gatewayState === 'authorized', 'reprobe reconnected after quota pause')
  assert.equal(engine.status().pauseReason, undefined)

  upstream.write(wsFrame({ type: 'relay-quota-status', exhausted: false, quotaState }))
  await waitFor(() => engine.status().relayQuotaState?.level === 'warning', 'quota state before disconnect')
  upstream.end()
  await waitFor(
    () => engine.status().relayQuotaState === undefined && engine.status().relayQuotaExhausted === undefined,
    'disconnect clears quota state and exhaustion',
  )
  engine.stop()
  assert.equal(engine.status().relayQuotaState, undefined)
  assert.equal(engine.status().relayQuotaExhausted, undefined)
})

test('stop() clears an active relay quota warning while the connection is still open', async (t) => {
  const { gateway, engine } = await startManualClockEngine(t)
  const quotaState = {
    level: 'warning',
    pct: 84,
    usedBytes: 8400,
    baseQuotaBytes: 10000,
    packRemainingBytes: 0,
    softThrottled: false,
    hardStopped: false,
  }
  gateway.send({ type: 'relay-quota-status', exhausted: false, quotaState })
  await waitFor(() => engine.status().relayQuotaState?.level === 'warning', 'quota warning active')
  gateway.send({
    type: 'relay-quota-status',
    exhausted: true,
    quotaState: { ...quotaState, level: 'exhausted', pct: 100, hardStopped: true },
  })
  await waitFor(() => engine.status().relayQuotaExhausted === true, 'quota exhaustion active')
  assert.equal(engine.status().relayQuotaState.hardStopped, true)
  engine.stop()
  assert.equal(engine.status().relayQuotaState, undefined)
  assert.equal(engine.status().relayQuotaExhausted, undefined)
})

const CONTINUITY_ID = '0123456789abcdef0123456789abcdef'

function transientSystemError() {
  return Object.assign(
    new Error('A system error occurred: undefined returned undefined (undefined)'),
    { code: 'ERR_SYSTEM_ERROR' },
  )
}

function netsWithLocal() {
  return {
    lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    en0: [{ address: '192.168.1.10', family: 'IPv4', internal: false }],
  }
}

function netsWithoutLocal() {
  return {
    en0: [{ address: '192.168.1.10', family: 'IPv4', internal: false }],
  }
}

test('500ms addressWatch survives transient networkInterfaces ERR_SYSTEM_ERROR without abandoning ws', async (t) => {
  const cleanup = createCleanupStack(t)
  const uncaught = []
  const onUncaught = (err) => { uncaught.push(err) }
  process.on('uncaughtException', onUncaught)
  cleanup.add(() => process.removeListener('uncaughtException', onUncaught))
  try {
    const gateway = await startFakeWsGateway()
    cleanup.add(() => gateway.close())
    let mode = 'ok'
    let calls = 0
    let callsInTurn = 0
    let maxCallsInTurn = 0
    const readNets = () => {
      calls += 1
      callsInTurn += 1
      if (callsInTurn > maxCallsInTurn) maxCallsInTurn = callsInTurn
      if (callsInTurn === 1) queueMicrotask(() => { callsInTurn = 0 })
      if (mode === 'fail') throw transientSystemError()
      if (mode === 'without-local') return netsWithoutLocal()
      return netsWithLocal()
    }
    gateway.welcome = authorizedWelcome({ continuityId: CONTINUITY_ID })
    const node = await startBareNode(cleanup, gateway, { networkInterfaces: readNets })
    await waitFor(() => node.engine.status().gatewayState === 'authorized', 'authorized')
    maxCallsInTurn = 0

    const callsBeforeNormal = calls
    await waitFor(() => calls > callsBeforeNormal, 'first normal watch tick')
    assert.equal(maxCallsInTurn, 1, 'normal tick reads network interfaces once')
    assert.equal(gateway.upgradeCount(), 1, 'normal tick keeps the ws alive')

    mode = 'fail'
    const callsBeforeFailure = calls
    await waitFor(() => calls - callsBeforeFailure >= 2, 'two failed watch ticks')
    assert.equal(maxCallsInTurn, 1, 'each failed tick reads network interfaces once')
    assert.equal(
      node.logs.filter((line) => line.includes('networkInterfaces() failed transiently')).length,
      1,
      'continuous failures log once per failing edge',
    )
    assert.equal(node.engine.status().gatewayState, 'authorized')
    assert.equal(gateway.upgradeCount(), 1, 'transient read failure must not abandon the ws')

    mode = 'without-local'
    await waitFor(
      () => gateway.upgradeCount() >= 2 && node.engine.status().gatewayState === 'authorized',
      'ws reconnects and re-authorizes after local address disappears',
    )
    assert.equal(node.engine.status().gatewayState, 'authorized')
    assert.deepEqual(uncaught, [])
  } finally {
    await cleanup.run()
  }
  assert.deepEqual(uncaught, [])
})

test('challenge/welcome transient networkInterfaces failure still authorizes, mounts addressWatch, and initializes lan key cleanly', async (t) => {
  const cleanup = createCleanupStack(t)
  const uncaught = []
  const onUncaught = (err) => { uncaught.push(err) }
  process.on('uncaughtException', onUncaught)
  cleanup.add(() => process.removeListener('uncaughtException', onUncaught))
  try {
    const gateway = await startFakeWsGateway({ challenge: true })
    cleanup.add(() => gateway.close())
    let mode = 'fail'
    let calls = 0
    let callsInTurn = 0
    let maxCallsInTurn = 0
    const readNets = () => {
      calls += 1
      callsInTurn += 1
      if (callsInTurn > maxCallsInTurn) maxCallsInTurn = callsInTurn
      if (callsInTurn === 1) queueMicrotask(() => { callsInTurn = 0 })
      if (mode === 'fail') throw transientSystemError()
      if (mode === 'without-local') return netsWithoutLocal()
      return netsWithLocal()
    }
    gateway.welcome = authorizedWelcome({ continuityId: CONTINUITY_ID })
    const node = await startBareNode(cleanup, gateway, { networkInterfaces: readNets })
    await waitFor(() => node.engine.status().gatewayState === 'authorized', 'authorized despite failing reads')
    const authMessages = gateway.clientMessages.filter((message) => message.type === 'auth')
    assert.equal(authMessages.length, 1, 'challenge/auth handshake completed before welcome')
    assert.deepEqual(authMessages[0].lanEndpoints, [], 'challenge-stage read failure degrades lanEndpoints to []')
    assert.ok(calls >= 3, 'punch ready, challenge auth, and welcome all attempted interface reads')
    assert.equal(
      node.logs.filter((line) => line.includes('networkInterfaces() failed transiently')).length,
      1,
      'welcome failure logs once',
    )
    assert.equal(gateway.upgradeCount(), 1)
    maxCallsInTurn = 0

    mode = 'ok'
    const callsBeforeRecovery = calls
    await waitFor(() => calls > callsBeforeRecovery, 'first recovery watch tick')
    assert.equal(maxCallsInTurn, 1, 'recovery tick reads network interfaces once')
    assert.equal(
      gateway.clientMessages.filter((message) => message.type === 'relay-catalog').length,
      0,
      'recovered snapshot initializes lastSelfLanKey without a spurious re-anchor refresh',
    )

    const callsAfterRecovery = calls
    await waitFor(() => calls > callsAfterRecovery, 'second recovery watch tick')
    assert.equal(gateway.upgradeCount(), 1, 'address still present keeps ws alive')
    assert.equal(node.engine.status().gatewayState, 'authorized')

    mode = 'without-local'
    await waitFor(
      () => gateway.upgradeCount() >= 2 && node.engine.status().gatewayState === 'authorized',
      'ws reconnects and re-authorizes after local address disappears',
    )
    assert.equal(node.engine.status().gatewayState, 'authorized')
    assert.deepEqual(uncaught, [])
  } finally {
    await cleanup.run()
  }
  assert.deepEqual(uncaught, [])
})

test('welcome with two peers reads networkInterfaces once when healthy and under forceRelay', async (t) => {
  const cleanup = createCleanupStack(t)
  const uncaught = []
  const onUncaught = (err) => { uncaught.push(err) }
  process.on('uncaughtException', onUncaught)
  cleanup.add(() => process.removeListener('uncaughtException', onUncaught))
  try {
    let calls = 0
    let callsAtAuth = 0
    const readNets = () => {
      calls += 1
      return netsWithLocal()
    }
    const gateway = await startFakeWsGateway({ challenge: true, onAuth: () => { callsAtAuth = calls } })
    cleanup.add(() => gateway.close())
    const peerA = generatePeerIdentity()
    const peerB = generatePeerIdentity()
    const peers = [
      { nodeId: peerA.nodeId, publicKeyHex: peerA.publicKeyHex, name: 'peer-a', lanEndpoints: [], reflexiveEndpoint: null, connSeq: 1 },
      { nodeId: peerB.nodeId, publicKeyHex: peerB.publicKeyHex, name: 'peer-b', lanEndpoints: [], reflexiveEndpoint: null, connSeq: 1 },
    ]
    gateway.welcome = authorizedWelcome({ peers })
    const node = await startBareNode(cleanup, gateway, { networkInterfaces: readNets, relayPool: fakePool() })
    await waitFor(
      () => node.engine.status().gatewayState === 'authorized' && node.engine.status().peers.length === 2,
      'authorized with two peers',
    )
    assert.equal(gateway.clientMessages.filter((message) => message.type === 'auth').length, 1)
    assert.equal(calls - callsAtAuth, 1, 'single welcome with two peers reads networkInterfaces exactly once')

    const callsBeforeForceRelay = calls
    gateway.send({ type: 'welcome', status: 'authorized', maxPeers: 8, forceRelay: true, peers })
    await waitFor(() => node.engine.status().forceRelay === true, 'forceRelay welcome applied')
    assert.equal(calls - callsBeforeForceRelay, 1, 'forceRelay welcome with two peers also reads networkInterfaces once')
    assert.deepEqual(uncaught, [])
  } finally {
    await cleanup.run()
  }
  assert.deepEqual(uncaught, [])
})

test('welcome with two peers reads networkInterfaces once when the first read fails', async (t) => {
  const cleanup = createCleanupStack(t)
  const uncaught = []
  const onUncaught = (err) => { uncaught.push(err) }
  process.on('uncaughtException', onUncaught)
  cleanup.add(() => process.removeListener('uncaughtException', onUncaught))
  try {
    let calls = 0
    let callsAtAuth = 0
    const readNets = () => {
      calls += 1
      throw transientSystemError()
    }
    const gateway = await startFakeWsGateway({ challenge: true, onAuth: () => { callsAtAuth = calls } })
    cleanup.add(() => gateway.close())
    const peerA = generatePeerIdentity()
    const peerB = generatePeerIdentity()
    gateway.welcome = authorizedWelcome({
      peers: [
        { nodeId: peerA.nodeId, publicKeyHex: peerA.publicKeyHex, name: 'peer-a', lanEndpoints: [], reflexiveEndpoint: null, connSeq: 1 },
        { nodeId: peerB.nodeId, publicKeyHex: peerB.publicKeyHex, name: 'peer-b', lanEndpoints: [], reflexiveEndpoint: null, connSeq: 1 },
      ],
    })
    const node = await startBareNode(cleanup, gateway, { networkInterfaces: readNets, relayPool: fakePool() })
    await waitFor(
      () => node.engine.status().gatewayState === 'authorized' && node.engine.status().peers.length === 2,
      'authorized with two peers despite failing reads',
    )
    const authMessages = gateway.clientMessages.filter((message) => message.type === 'auth')
    assert.equal(authMessages.length, 1)
    assert.deepEqual(authMessages[0].lanEndpoints, [])
    assert.equal(calls - callsAtAuth, 1, 'single failing welcome with two peers reads networkInterfaces exactly once')
    assert.equal(
      node.logs.filter((line) => line.includes('networkInterfaces() failed transiently')).length,
      1,
      'welcome failure logs once without continuityId',
    )
    assert.deepEqual(uncaught, [])
  } finally {
    await cleanup.run()
  }
  assert.deepEqual(uncaught, [])
})

test('PeerEngine parses peer natType and portDelta from welcome, peer-joined, and punch-coordinate and forwards them to punch', async (t) => {
  const gateway = await startFakeWsGateway({ challenge: true })
  const peerWelcome = generatePeerIdentity()
  const peerJoined = generatePeerIdentity()
  const sentPorts = []

  const spySocket = dgram.createSocket('udp4')
  await new Promise((resolve) => spySocket.bind(0, '127.0.0.1', resolve))
  const origSend = spySocket.send.bind(spySocket)
  spySocket.send = (buf, port, host, ...rest) => {
    sentPorts.push({ host, port })
    return origSend(buf, port, host, ...rest)
  }

  gateway.welcome = authorizedWelcome({
    peers: [
      {
        nodeId: peerWelcome.nodeId,
        publicKeyHex: peerWelcome.publicKeyHex,
        name: 'sym-welcome',
        lanEndpoints: [],
        reflexiveEndpoint: '127.0.0.1:41000',
        natType: 'symmetric',
        portDelta: 3,
        connSeq: 1,
      },
    ],
  })

  const cleanup = createCleanupStack(t)
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-nat-stride-'))
  cleanup.rmTempDir(home)
  const stateFile = path.join(home, 'zen-remote-state.json')
  const identity = ensurePeerIdentity(stateFile)
  writePeerNetwork(stateFile, {
    gatewayWsUrl: `ws://127.0.0.1:${gateway.port}`,
    gatewayHttpOrigin: `http://127.0.0.1:${gateway.port}`,
    networkId: randomHex(8),
    joinedAt: 1,
  })
  const engine = createPeerEngine({
    stateFile,
    identity,
    relayPool: fakePool(),
    relayHandler: () => undefined,
    relaySecret: () => 'test',
    serverName: () => 'nat-stride-node',
    udpSocket: spySocket,
    udpProbe: null,
    log: () => {},
  })
  cleanup.add(async () => {
    engine.stop()
    try { spySocket.close() } catch {}
    await gateway.close()
  })
  engine.resumeFromState()

  await waitFor(
    () => engine.status().gatewayState === 'authorized' && engine.status().peers.length === 1,
    'authorized with welcome symmetric peer',
  )

  // Local NAT transitions to cone via nat-updated -> triggers predicted spray for welcome peer (stride +3)
  sentPorts.length = 0
  gateway.send({ type: 'nat-updated', natType: 'cone' })
  await waitFor(
    () => sentPorts.some((p) => p.host === '127.0.0.1' && p.port === 41015),
    'welcome symmetric peer receives a stride-exclusive (+15) HELLO outside the legacy +1 range',
  )

  // peer-joined with symmetric + portDelta=4 -> immediately sprays stride +4
  sentPorts.length = 0
  gateway.send({
    type: 'peer-joined',
    nodeId: peerJoined.nodeId,
    publicKeyHex: peerJoined.publicKeyHex,
    name: 'sym-joined',
    lanEndpoints: [],
    reflexiveEndpoint: '127.0.0.1:42000',
    natType: 'symmetric',
    portDelta: 4,
    connSeq: 2,
  })
  await waitFor(
    () => sentPorts.some((p) => p.host === '127.0.0.1' && p.port === 42016),
    'peer-joined symmetric peer receives a stride-exclusive (+16) HELLO outside the legacy +1 range',
  )

  // punch-coordinate updates portDelta to +5 on same reflexiveEndpoint -> sprays stride +5
  sentPorts.length = 0
  gateway.send({
    type: 'punch-coordinate',
    peerNodeId: peerJoined.nodeId,
    publicKeyHex: peerJoined.publicKeyHex,
    lanEndpoints: [],
    reflexiveEndpoint: '127.0.0.1:42000',
    natType: 'symmetric',
    portDelta: 5,
    connSeq: 2,
  })
  await waitFor(
    () => sentPorts.some((p) => p.host === '127.0.0.1' && p.port === 42025),
    'punch-coordinate updated portDelta triggers the new stride-exclusive (+25) HELLO',
  )
})

test('r-156 MF-1: same-connection welcome forceRelay=true tears down active prediction spray', async (t) => {
  const peer = generatePeerIdentity()
  const peerEntry = {
    nodeId: peer.nodeId,
    publicKeyHex: peer.publicKeyHex,
    name: 'sym',
    lanEndpoints: [],
    reflexiveEndpoint: '127.0.0.1:41000',
    natType: 'symmetric',
    portDelta: 3,
    connSeq: 1,
  }
  const env = await startStrideSpyEngine(t, authorizedWelcome({ peers: [peerEntry] }))
  env.gateway.send({ type: 'nat-updated', natType: 'cone' })
  await waitFor(() => env.sentPorts.some((entry) => entry.port === 41015), 'prediction spray active before forceRelay')

  env.gateway.send({
    type: 'welcome',
    status: 'authorized',
    maxPeers: 8,
    forceRelay: true,
    peers: [{ ...peerEntry, reflexiveEndpoint: null, portDelta: null }],
  })
  await waitFor(() => env.engine.status().forceRelay === true, 'same-connection welcome applied forceRelay')
  const quietFrom = env.sentPorts.length
  env.clock.advance(20_000)
  assert.equal(env.sentPorts.length, quietFrom, 'no UDP HELLOs fire across the punch window or reprobe interval')
  assert.equal(env.engine.status().peers[0]?.path, 'relay')
})

test('r-156 MF-2: symmetric portDelta:null disables prediction while an omitted legacy stride keeps the +1 fallback', async (t) => {
  for (const explicitNull of [true, false]) {
    const peer = generatePeerIdentity()
    const peerEntry = {
      nodeId: peer.nodeId,
      publicKeyHex: peer.publicKeyHex,
      name: 'sym',
      lanEndpoints: [],
      reflexiveEndpoint: '127.0.0.1:41000',
      natType: 'symmetric',
      connSeq: 1,
      ...(explicitNull ? { portDelta: null } : {}),
    }
    const env = await startStrideSpyEngine(t, authorizedWelcome({ peers: [peerEntry] }))
    const beforeCone = env.sentPorts.length
    env.gateway.send({ type: 'nat-updated', natType: 'cone' })
    await waitFor(() => env.engine.status().natType === 'cone', `local cone applied (explicit null: ${String(explicitNull)})`)

    if (explicitNull) {
      assert.equal(env.sentPorts.length, beforeCone, 'explicit null adds no predicted HELLOs immediately')
      env.clock.advance(100)
      const ports = [...new Set(env.sentPorts.slice(beforeCone).map((entry) => entry.port))]
      assert.deepEqual(ports, [41000], 'explicit null probes only the exact reflexive endpoint')
    } else {
      const ports = new Set(env.sentPorts.slice(beforeCone).map((entry) => entry.port))
      for (let step = 1; step <= 12; step += 1) {
        assert.ok(ports.has(41000 + step), `legacy omission keeps sequential +${step} prediction`)
      }
      for (const port of [40999, 40998, 40997, 40996]) {
        assert.ok(ports.has(port), `legacy omission keeps reverse prediction ${port}`)
      }
      assert.equal(ports.has(41013), false, 'legacy fallback stops at the 12-forward-port bound')
    }
  }
})

test('r-156 MF-5: stride updates stop probing obsolete targets and explicit null suppresses prediction', async (t) => {
  const peer = generatePeerIdentity()
  const env = await startStrideSpyEngine(t, authorizedWelcome({
    peers: [{
      nodeId: peer.nodeId,
      publicKeyHex: peer.publicKeyHex,
      name: 'sym',
      lanEndpoints: [],
      reflexiveEndpoint: '127.0.0.1:42000',
      natType: 'symmetric',
      portDelta: 4,
      connSeq: 1,
    }],
  }))
  env.gateway.send({ type: 'nat-updated', natType: 'cone' })
  await waitFor(() => env.sentPorts.some((entry) => entry.port === 42016), 'initial +4 spray')

  const beforeUpdate = env.sentPorts.length
  const beforeUpdateLogs = env.logs.filter((line) => line.includes(`beginPunch(${peer.nodeId})`)).length
  env.gateway.send({
    type: 'punch-coordinate',
    peerNodeId: peer.nodeId,
    publicKeyHex: peer.publicKeyHex,
    lanEndpoints: [],
    reflexiveEndpoint: '127.0.0.1:42000',
    natType: 'symmetric',
    portDelta: 5,
    connSeq: 1,
  })
  await waitFor(
    () => env.logs.filter((line) => line.includes(`beginPunch(${peer.nodeId})`)).length > beforeUpdateLogs,
    'updated +5 stride applied',
  )
  env.clock.advance(100)
  await waitFor(
    () => env.sentPorts.slice(beforeUpdate).some((entry) => entry.port === 42025),
    'updated +5 spray',
  )
  const beforeNextRound = env.sentPorts.length
  env.clock.advance(100)
  const roundPorts = env.sentPorts.slice(beforeNextRound).map((entry) => entry.port)
  assert.equal(roundPorts.includes(42016), false, 'the obsolete +4 target is never probed after the stride update')
  assert.ok(roundPorts.includes(42025), 'the next round sends the current +5 target list')

  const beforeNull = env.logs.filter((line) => line.includes(`beginPunch(${peer.nodeId})`)).length
  env.gateway.send({
    type: 'punch-coordinate',
    peerNodeId: peer.nodeId,
    publicKeyHex: peer.publicKeyHex,
    lanEndpoints: [],
    reflexiveEndpoint: '127.0.0.1:42000',
    natType: 'symmetric',
    portDelta: null,
    connSeq: 1,
  })
  await waitFor(
    () => env.logs.filter((line) => line.includes(`beginPunch(${peer.nodeId})`)).length > beforeNull,
    'explicit null stride applied',
  )
  const beforeNullRound = env.sentPorts.length
  env.clock.advance(100)
  const nullPorts = [...new Set(env.sentPorts.slice(beforeNullRound).map((entry) => entry.port))]
  assert.deepEqual(nullPorts, [42000], 'explicit null suppresses every predicted port')

  const beforeRearmLogs = env.logs.filter((line) => line.includes(`beginPunch(${peer.nodeId})`)).length
  env.gateway.send({
    type: 'punch-coordinate',
    peerNodeId: peer.nodeId,
    publicKeyHex: peer.publicKeyHex,
    lanEndpoints: [],
    reflexiveEndpoint: '127.0.0.1:42000',
    natType: 'symmetric',
    portDelta: 5,
    connSeq: 1,
  })
  await waitFor(
    () => env.logs.filter((line) => line.includes(`beginPunch(${peer.nodeId})`)).length > beforeRearmLogs,
    'symmetric +5 stride re-applied',
  )
  env.clock.advance(100)
  await waitFor(
    () => env.sentPorts.some((entry) => entry.port === 42025),
    're-applied +5 spray',
  )

  const beforeConeLogs = env.logs.filter((line) => line.includes(`beginPunch(${peer.nodeId})`)).length
  env.gateway.send({
    type: 'punch-coordinate',
    peerNodeId: peer.nodeId,
    publicKeyHex: peer.publicKeyHex,
    lanEndpoints: [],
    reflexiveEndpoint: '127.0.0.1:42000',
    natType: 'cone',
    portDelta: 5,
    connSeq: 1,
  })
  await waitFor(
    () => env.logs.filter((line) => line.includes(`beginPunch(${peer.nodeId})`)).length > beforeConeLogs,
    'non-symmetric reclassification applied',
  )
  const beforeConeRound = env.sentPorts.length
  env.clock.advance(100)
  const conePorts = [...new Set(env.sentPorts.slice(beforeConeRound).map((entry) => entry.port))]
  assert.deepEqual(conePorts, [42000], 'non-symmetric natType clears a stale stride')
})

test('PeerEngine delegates UDP socket ownership to PeerPunchManager, recovers on fatal error, re-runs STUN on new socket, and re-punches eligible peers', async (t) => {
  const cleanup = createCleanupStack(t)
  const gateway = await startFakeWsGateway()
  const stunListener = await startProbeListener()
  const peerListener = await startProbeListener()
  const disabledPeerListener = await startProbeListener()
  cleanup.add(async () => {
    await disabledPeerListener.close()
    await peerListener.close()
    await stunListener.close()
    await gateway.close()
  })

  const createdUdp4 = []
  const listening = new WeakMap()
  const sentBySocket = new WeakMap()
  const origCreateSocket = dgram.createSocket.bind(dgram)
  t.mock.method(dgram, 'createSocket', (opts) => {
    const sock = origCreateSocket(opts)
    const type = typeof opts === 'string' ? opts : opts?.type
    if (type === 'udp4') {
      const ready = deferred()
      listening.set(sock, ready.promise)
      sock.once('listening', () => ready.resolve())
      const sends = []
      sentBySocket.set(sock, sends)
      const origSend = sock.send.bind(sock)
      sock.send = (...args) => {
        sends.push(args[1])
        return origSend(...args)
      }
      createdUdp4.push(sock)
    }
    return sock
  })

  const clock = manualClock()

  const peerIdentity = generatePeerIdentity()
  const disabledPeerIdentity = generatePeerIdentity()
  gateway.welcome = authorizedWelcome({
    stun: { primaryPort: stunListener.port, altPort: null },
    peers: [
      {
        nodeId: peerIdentity.nodeId,
        publicKeyHex: peerIdentity.publicKeyHex,
        name: 'peer-recover',
        lanEndpoints: [`127.0.0.1:${peerListener.port}`],
        reflexiveEndpoint: null,
        connSeq: 1,
      },
      {
        nodeId: disabledPeerIdentity.nodeId,
        publicKeyHex: disabledPeerIdentity.publicKeyHex,
        name: 'peer-disabled',
        lanEndpoints: [`127.0.0.1:${disabledPeerListener.port}`],
        reflexiveEndpoint: null,
        connSeq: 1,
      },
    ],
  })

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-udp-recover-'))
  cleanup.rmTempDir(home)
  const stateFile = path.join(home, 'zen-remote-state.json')
  const identity = ensurePeerIdentity(stateFile)
  const networkId = randomHex(8)
  writePeerNetwork(stateFile, {
    gatewayWsUrl: `ws://127.0.0.1:${gateway.port}`,
    gatewayHttpOrigin: `http://127.0.0.1:${gateway.port}`,
    networkId,
    joinedAt: 1,
  })
  const logs = []
  const engine = createPeerEngine({
    stateFile,
    identity,
    relayPool: fakePool(),
    relayHandler: () => undefined,
    relaySecret: () => 'test',
    serverName: () => 'recover-node',
    clock,
    stunProbeTimeoutMs: 120,
    punch: {
      punchIntervalMs: 30,
      punchRounds: 2,
      punchWindowMs: 120,
      reprobeInitialDelaysMs: [60_000, 60_000],
      reprobeIntervalMs: 60_000,
      enableIpv6: false,
    },
    log: (line) => logs.push(line),
  })
  cleanup.add(() => engine.stop())
  engine.resumeFromState()

  await waitFor(() => engine.status().gatewayState === 'authorized', 'engine authorized')
  await waitFor(() => stunListener.packets.length >= 1, 'initial STUN probe sent')
  await waitFor(() => peerListener.packets.some((p) => p.parsed?.kind === 'zr-hello'), 'initial peer HELLO sent')
  await waitFor(
    () => disabledPeerListener.packets.some((p) => p.parsed?.kind === 'zr-hello'),
    'initial disabled-peer HELLO sent',
  )
  engine.setNodeDisabled(disabledPeerIdentity.nodeId, true)
  await waitFor(
    () => engine.status().peers.some((member) => member.nodeId === disabledPeerIdentity.nodeId && member.state === 'disabled'),
    'disabled peer marked ineligible',
  )
  // Advance the virtual clock through the punch window so the peer enters idle
  // and recovery must actively re-punch it.
  clock.advance(120)
  await waitFor(() => engine.status().peers[0]?.path === 'relay', 'peer fell back to relay after punch window')
  const disabledHellosBeforeRecovery = disabledPeerListener.packets.filter((p) => p.parsed?.kind === 'zr-hello').length

  assert.equal(createdUdp4.length, 1, 'PeerPunchManager owns the single production udp4 socket')
  const firstSock = createdUdp4[0]
  const firstPort = firstSock.address().port
  assert.equal(stunListener.packets[0].rinfo.port, firstPort, 'initial STUN probe uses primary socket')
  assert.equal(
    peerListener.packets.find((p) => p.parsed?.kind === 'zr-hello').rinfo.port,
    firstPort,
    'initial peer HELLO uses primary socket',
  )

  const stunCountBefore = stunListener.packets.length
  const helloCountBefore = peerListener.packets.filter((p) => p.parsed?.kind === 'zr-hello').length

  // Emit fatal error on the live owned socket
  firstSock.emit('error', Object.assign(new Error('bad fd'), { code: 'EBADF' }))

  assert.equal(createdUdp4.length, 2, 'replacement udp4 socket created immediately')
  const secondSock = createdUdp4[1]
  assert.notEqual(secondSock, firstSock, 'recovery binds a distinct replacement socket instance')
  await withTimeout(listening.get(secondSock), 1000, 'replacement udp4 socket bound')
  const secondPort = secondSock.address().port

  await waitFor(
    () => stunListener.packets.slice(stunCountBefore).some((p) => p.parsed?.type === 'stun-probe' && p.rinfo.port === secondPort),
    'STUN probe re-sent on replacement socket',
  )
  await waitFor(
    () => peerListener.packets.slice(helloCountBefore).some((p) => p.parsed?.kind === 'zr-hello' && p.rinfo.port === secondPort),
    'eligible peer re-punched on replacement socket',
  )
  assert.equal(
    disabledPeerListener.packets.filter((p) => p.parsed?.kind === 'zr-hello').length,
    disabledHellosBeforeRecovery,
    'socket recovery skips disabled peers',
  )

  // While forceRelay is active, socket recovery stays silent (no STUN probe or re-punch)
  gateway.send({ type: 'network-updated', networkId, forceRelay: true })
  await waitFor(() => engine.status().forceRelay === true, 'forceRelay enabled')
  const stunCountForceRelay = stunListener.packets.length
  const helloCountForceRelay = peerListener.packets.filter((p) => p.parsed?.kind === 'zr-hello').length

  clock.advance(1_000)
  secondSock.emit('error', Object.assign(new Error('net unreachable'), { code: 'ENETUNREACH' }))
  assert.equal(createdUdp4.length, 3, 'third udp4 socket created under forceRelay')
  const thirdSock = createdUdp4[2]
  await withTimeout(listening.get(thirdSock), 1000, 'third udp4 socket bound')
  assert.deepEqual(sentBySocket.get(thirdSock), [], 'no STUN probe or peer frame leaves the socket during forceRelay')
  assert.equal(stunListener.packets.length, stunCountForceRelay, 'no STUN probe during forceRelay')
  assert.equal(
    peerListener.packets.filter((p) => p.parsed?.kind === 'zr-hello').length,
    helloCountForceRelay,
    'no peer re-punch during forceRelay',
  )
  assert.equal(
    disabledPeerListener.packets.filter((p) => p.parsed?.kind === 'zr-hello').length,
    disabledHellosBeforeRecovery,
    'forceRelay socket recovery skips disabled peers',
  )
})

test('PeerEngine skips STUN while the primary UDP socket is recovering and probes once on the bound replacement', async (t) => {
  const cleanup = createCleanupStack(t)
  const gateway = await startFakeWsGateway()
  const stunListener = await startProbeListener()
  cleanup.add(async () => {
    await stunListener.close()
    await gateway.close()
  })

  const createdUdp4 = []
  const listening = new WeakMap()
  const sentBySocket = new WeakMap()
  const deferredBinds = []
  let deferNextBind = false
  const origCreateSocket = dgram.createSocket.bind(dgram)
  t.mock.method(dgram, 'createSocket', (opts) => {
    const sock = origCreateSocket(opts)
    const type = typeof opts === 'string' ? opts : opts?.type
    if (type === 'udp4') {
      const ready = deferred()
      listening.set(sock, ready.promise)
      sock.once('listening', () => ready.resolve())
      const sends = []
      sentBySocket.set(sock, sends)
      const origSend = sock.send.bind(sock)
      sock.send = (...args) => {
        sends.push(args[1])
        return origSend(...args)
      }
      if (deferNextBind) {
        deferNextBind = false
        const origBind = sock.bind.bind(sock)
        sock.bindCalls = []
        sock.bind = (...args) => {
          sock.bindCalls.push(args)
          if (sock.bindCalls.length > 1) {
            throw Object.assign(new Error('bind already called'), { code: 'ERR_SOCKET_BIND_ALREADY_CALLED' })
          }
          deferredBinds.push(() => origBind(...args))
        }
      }
      createdUdp4.push(sock)
    }
    return sock
  })

  const clock = manualClock()

  gateway.welcome = authorizedWelcome({
    stun: { primaryPort: stunListener.port, altPort: null },
    peers: [],
  })

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-udp-stun-recover-'))
  cleanup.rmTempDir(home)
  const stateFile = path.join(home, 'zen-remote-state.json')
  const identity = ensurePeerIdentity(stateFile)
  const networkId = randomHex(8)
  writePeerNetwork(stateFile, {
    gatewayWsUrl: `ws://127.0.0.1:${gateway.port}`,
    gatewayHttpOrigin: `http://127.0.0.1:${gateway.port}`,
    networkId,
    joinedAt: 1,
  })
  const engine = createPeerEngine({
    stateFile,
    identity,
    relayPool: fakePool(),
    relayHandler: () => undefined,
    relaySecret: () => 'test',
    serverName: () => 'stun-recover-node',
    clock,
    stunProbeTimeoutMs: 120,
    punch: { enableIpv6: false },
    log: () => {},
  })
  cleanup.add(() => engine.stop())
  engine.resumeFromState()

  await waitFor(() => engine.status().gatewayState === 'authorized', 'engine authorized')
  await waitFor(() => stunListener.packets.length >= 1, 'initial STUN probe sent')
  assert.equal(createdUdp4.length, 1, 'PeerPunchManager owns the single production udp4 socket')
  const firstSock = createdUdp4[0]
  const firstPort = firstSock.address().port
  assert.equal(stunListener.packets[0].rinfo.port, firstPort, 'initial STUN probe uses primary socket')

  deferNextBind = true
  firstSock.emit('error', Object.assign(new Error('bad fd'), { code: 'EBADF' }))
  assert.equal(createdUdp4.length, 2, 'replacement udp4 socket created immediately')
  const secondSock = createdUdp4[1]
  assert.equal(secondSock.bindCalls.length, 1, 'replacement bind called once')
  assert.deepEqual(secondSock.bindCalls[0], [{ port: 0, address: '0.0.0.0' }])

  const stunBeforeReprobe = stunListener.packets.length
  engine.reprobePunch()
  await Promise.resolve()
  assert.equal(secondSock.bindCalls.length, 1, 'concurrent reprobe never calls bind(0) on the recovering socket')
  assert.deepEqual(sentBySocket.get(secondSock), [], 'recovering socket sends nothing while unbound')
  assert.equal(stunListener.packets.length, stunBeforeReprobe, 'STUN probe is skipped while the primary socket recovers')

  deferredBinds.shift()()
  await withTimeout(listening.get(secondSock), 1000, 'replacement udp4 socket bound')
  const secondPort = secondSock.address().port
  assert.notEqual(secondSock, firstSock, 'recovery binds a distinct replacement socket instance')
  await waitFor(
    () => stunListener.packets.slice(stunBeforeReprobe).some(
      (packet) => packet.parsed?.type === 'stun-probe' && packet.rinfo.port === secondPort,
    ),
    'STUN probe sent on the bound replacement socket',
  )
  assert.equal(secondSock.bindCalls.length, 1)
})

test('syncSelfLanKey: interface change triggers forced STUN probe and re-punches eligible peers while respecting forceRelay', async (t) => {
  const cleanup = createCleanupStack(t)
  const gateway = await startFakeWsGateway()
  const listener = await startProbeListener()
  const peerSock = await openUdp()
  const disabledPeerSock = await openUdp()
  cleanup.add(async () => {
    const closing = waitClose(peerSock)
    const disabledClosing = waitClose(disabledPeerSock)
    peerSock.close()
    disabledPeerSock.close()
    await closing
    await disabledClosing
    await listener.close()
    await gateway.close()
  })

  const peerHellos = []
  peerSock.on('message', (msg) => {
    if (msg.length > 0) peerHellos.push(msg)
  })
  const disabledPeerHellos = []
  disabledPeerSock.on('message', (msg) => {
    if (msg.length > 0) disabledPeerHellos.push(msg)
  })

  const peer = generatePeerIdentity()
  const peerEndpoint = endpointOf(peerSock)
  const disabledPeer = generatePeerIdentity()
  const disabledPeerEndpoint = endpointOf(disabledPeerSock)
  let currentLanIp = '192.0.2.10'
  const readNets = () => ({
    lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }],
    en0: [{ address: currentLanIp, netmask: '255.255.255.0', family: 'IPv4', mac: '00:11:22:33:44:55', internal: false, cidr: `${currentLanIp}/24` }],
  })

  const clock = manualClock()
  const sentDatagrams = []
  const origCreateSocket = dgram.createSocket.bind(dgram)
  t.mock.method(dgram, 'createSocket', (opts) => {
    const sock = origCreateSocket(opts)
    const origSend = sock.send.bind(sock)
    sock.send = (...args) => {
      sentDatagrams.push(args)
      return origSend(...args)
    }
    return sock
  })
  gateway.welcome = authorizedWelcome({
    continuityId: CONTINUITY_ID,
    stun: { primaryPort: listener.port, altPort: null },
    peers: [
      {
        nodeId: peer.nodeId,
        publicKeyHex: peer.publicKeyHex,
        name: 'remote-peer',
        lanEndpoints: [peerEndpoint],
        reflexiveEndpoint: null,
        connSeq: 1,
      },
      {
        nodeId: disabledPeer.nodeId,
        publicKeyHex: disabledPeer.publicKeyHex,
        name: 'disabled-peer',
        lanEndpoints: [disabledPeerEndpoint],
        reflexiveEndpoint: null,
        connSeq: 1,
      },
    ],
  })
  const node = await startBareNode(cleanup, gateway, {
    clock,
    networkInterfaces: readNets,
    relayPool: fakePool(),
    punch: { punchRounds: 1, punchWindowMs: 400, reprobeInitialDelaysMs: [60_000, 120_000], reprobeIntervalMs: 60_000 },
  })
  await waitFor(() => node.engine.status().gatewayState === 'authorized', 'authorized')
  await waitFor(() => listener.packets.length >= 1, 'initial STUN probe sent')
  await waitFor(() => peerHellos.length >= 1, 'initial punch HELLO sent')
  await waitFor(() => disabledPeerHellos.length >= 1, 'initial disabled-peer HELLO sent')
  node.engine.setNodeDisabled(disabledPeer.nodeId, true)
  await waitFor(
    () => node.engine.status().peers.some((member) => member.nodeId === disabledPeer.nodeId && member.state === 'disabled'),
    'disabled peer marked ineligible',
  )
  const disabledHellosAfterDisable = disabledPeerHellos.length
  listener.replyNonce(listener.packets[0].parsed.nonce)
  await waitFor(() => node.logs.filter((line) => line.includes('STUN probe →')).length >= 1, 'initial STUN probe settled')

  // Expire initial punch window so peer transitions to fallback state
  clock.advance(500)
  await waitFor(() => node.engine.status().peers[0]?.path === 'relay', 'peer fell back to relay')

  const stunBefore = listener.packets.length
  const hellosBefore = peerHellos.length
  currentLanIp = '192.0.2.20'
  // addressWatch polls every 500ms and calls syncSelfLanKey(nets)
  clock.advance(500)
  await waitFor(() => listener.packets.length > stunBefore, 'forced STUN probe sent on interface change')
  await waitFor(() => peerHellos.length > hellosBefore, 'beginPunch re-sent HELLO on interface change')
  assert.equal(disabledPeerHellos.length, disabledHellosAfterDisable, 'interface change skips disabled peers')

  // A second interface change while the previous probe is still in flight still
  // issues a follow-up probe instead of being coalesced onto the stale context.
  const stunAfterFirst = listener.packets.length
  const sendsAfterFirst = sentDatagrams.length
  currentLanIp = '192.0.2.25'
  clock.advance(500)
  assert.ok(sentDatagrams.length > sendsAfterFirst, 'follow-up STUN probe sent on second interface change')
  await waitFor(() => listener.packets.length > stunAfterFirst, 'follow-up STUN probe observed')
  assert.equal(disabledPeerHellos.length, disabledHellosAfterDisable, 'follow-up interface change skips disabled peers')

  // Under forceRelay, interface changes must not send STUN probes or punch HELLOs
  gateway.send({ type: 'network-updated', networkId: node.networkId, forceRelay: true })
  await waitFor(() => node.engine.status().forceRelay === true, 'forceRelay enabled')
  const stunUnderForceRelay = listener.packets.length
  const hellosUnderForceRelay = peerHellos.length
  const sendsUnderForceRelay = sentDatagrams.length
  currentLanIp = '192.0.2.30'
  clock.advance(500)
  assert.equal(sentDatagrams.length, sendsUnderForceRelay, 'forceRelay skips STUN probe and punch HELLOs on interface change')
  assert.equal(listener.packets.length, stunUnderForceRelay, 'forceRelay skips STUN probe on interface change')
  assert.equal(peerHellos.length, hellosUnderForceRelay, 'forceRelay skips beginPunch on interface change')
})

test('armPathReport: refreshes STUN on stunKeepFreshMs for idle and LAN-only nodes and skips under forceRelay', async (t) => {
  const cleanup = createCleanupStack(t)
  // Part 1: idle node (0 eligible peers) with verified natType='cone'
  {
    const gateway = await startFakeWsGateway()
    const listener = await startProbeListener()
    cleanup.add(async () => { await listener.close(); await gateway.close() })

    const clock = manualClock()
    gateway.welcome = authorizedWelcome({ stun: { primaryPort: listener.port, altPort: null } })
    const node = await startBareNode(cleanup, gateway, {
      clock,
      pathReportMs: 15_000,
      stunKeepFreshMs: 60_000,
    })
    await waitFor(() => node.engine.status().gatewayState === 'authorized', 'idle authorized')
    await waitFor(() => listener.packets.length >= 1, 'initial STUN probe')
    listener.replyNonce(listener.packets[0].parsed.nonce)
    await waitFor(() => node.logs.filter((line) => line.includes('STUN probe →')).length >= 1, 'initial STUN settled')
    gateway.send({ type: 'nat-updated', natType: 'cone', reflexiveEndpoint: '203.0.113.10:40000' })
    await waitFor(() => node.engine.status().natType === 'cone', 'natType verified cone')

    // 15s, 30s, 45s ticks must not send keep-fresh yet
    clock.advance(45_000)
    assert.equal(listener.packets.length, 1, 'idle node waits until stunKeepFreshMs before refreshing')

    // 60s tick triggers periodic WAN STUN keep-fresh
    clock.advance(15_000)
    await waitFor(() => listener.packets.length === 2, 'idle node sends keep-fresh STUN at 60s')
    listener.replyNonce(listener.packets[1].parsed.nonce)
    await waitFor(() => node.logs.filter((line) => line.includes('STUN probe →')).length >= 2, 'first keep-fresh STUN settled')

    // Another 60s triggers the next keep-fresh probe
    clock.advance(60_000)
    await waitFor(() => listener.packets.length === 3, 'idle node sends second keep-fresh STUN at 120s')
    listener.replyNonce(listener.packets[2].parsed.nonce)
    await waitFor(() => node.logs.filter((line) => line.includes('STUN probe →')).length >= 3, 'second keep-fresh STUN settled')

    // forceRelay suppresses keep-fresh probes
    gateway.send({ type: 'network-updated', networkId: node.networkId, forceRelay: true })
    await waitFor(() => node.engine.status().forceRelay === true, 'forceRelay enabled')
    clock.advance(120_000)
    assert.equal(listener.packets.length, 3, 'forceRelay suppresses keep-fresh STUN')
  }

  // Part 2: LAN-only node (single eligible peer on direct LAN)
  {
    const listener = await startProbeListener()
    cleanup.add(() => listener.close())
    const env = await buildRttPair(cleanup, {
      cap: 300,
      engineOptions: {
        udpProbe: { primaryPort: listener.port },
        pathReportMs: 15_000,
        stunKeepFreshMs: 60_000,
        stunProbeTimeoutMs: 120,
      },
    })
    await env.waitReady()
    await env.sample(40)
    await env.sample(40)
    assert.equal(env.peerOf().path, 'lan', 'peer is direct LAN')
    await waitFor(() => listener.packets.length >= 1, 'initial STUN probe')
    listener.replyNonce(listener.packets[0].parsed.nonce)
    await waitFor(() => env.logs.filter((line) => line.includes('STUN probe →')).length >= 1, 'initial STUN settled')
    env.gateway.send({ type: 'nat-updated', natType: 'cone', reflexiveEndpoint: '203.0.113.11:40001' })
    await waitFor(() => env.engine.status().natType === 'cone', 'natType verified cone')

    const countBefore = listener.packets.length
    // Advance past 60s keep-fresh boundary while keeping LAN keepalives healthy
    const start = env.clock.now()
    while (env.clock.now() - start < 65_000) {
      await env.sample(40)
    }
    assert.equal(env.peerOf().path, 'lan', 'peer remained direct LAN')
    await waitFor(() => listener.packets.length > countBefore, 'LAN-only node sends periodic STUN keep-fresh')
  }
})

test('onDirectLost: triggers immediate forced STUN probe without waiting for pathReportMs', async (t) => {
  const cleanup = createCleanupStack(t)
  const listener = await startProbeListener()
  cleanup.add(() => listener.close())
  const env = await buildRttPair(cleanup, {
    cap: 300,
    engineOptions: {
      udpProbe: { primaryPort: listener.port },
      pathReportMs: 120_000,
      stunKeepFreshMs: 120_000,
      stunProbeTimeoutMs: 120,
    },
  })
  await env.waitReady()
  await env.sample(40)
  await env.sample(40)
  assert.equal(env.peerOf().path, 'lan')
  await waitFor(() => listener.packets.length >= 1, 'initial STUN probe')
  listener.replyNonce(listener.packets[0].parsed.nonce)
  await waitFor(() => env.logs.filter((line) => line.includes('STUN probe →')).length >= 1, 'initial STUN settled')

  const beforeLost = listener.packets.length
  env.gateB.dropAll = true
  await env.drain(14_000)
  await env.waitLost()
  assert.equal(env.peerOf().path, 'relay')
  // Clock has only moved ~21s total, well before pathReportMs (120s), yet STUN probe fires immediately
  await waitFor(() => listener.packets.length > beforeLost, 'onDirectLost immediately triggers forced STUN probe')
})

test('stunKeepFreshMs: invalid NaN/0/negative/Infinity values fall back to the 60s default cadence', async (t) => {
  for (const invalid of [NaN, 0, -100, Infinity]) {
    const cleanup = createCleanupStack(t)
    try {
      const gateway = await startFakeWsGateway()
      cleanup.add(() => gateway.close())
      const listener = await startProbeListener()
      cleanup.add(() => listener.close())
      const clock = manualClock()
      gateway.welcome = authorizedWelcome({ stun: { primaryPort: listener.port, altPort: null } })
      const node = await startBareNode(cleanup, gateway, {
        clock,
        pathReportMs: 15_000,
        stunKeepFreshMs: invalid,
      })
      await waitFor(() => node.engine.status().gatewayState === 'authorized', `${String(invalid)} authorized`)
      await waitFor(() => listener.packets.length >= 1, `${String(invalid)} initial STUN probe`)
      listener.replyNonce(listener.packets[0].parsed.nonce)
      await waitFor(
        () => node.logs.filter((line) => line.includes('STUN probe →')).length >= 1,
        `${String(invalid)} initial STUN settled`,
      )
      gateway.send({ type: 'nat-updated', natType: 'cone', reflexiveEndpoint: '203.0.113.10:40000' })
      await waitFor(() => node.engine.status().natType === 'cone', `${String(invalid)} natType cone`)
      clock.advance(45_000)
      assert.equal(
        listener.packets.length,
        1,
        `stunKeepFreshMs=${String(invalid)} must not refresh before the 60s default`,
      )
      clock.advance(15_000)
      await waitFor(
        () => listener.packets.length === 2,
        `stunKeepFreshMs=${String(invalid)} refreshes at the 60s default`,
      )
      listener.replyNonce(listener.packets[1].parsed.nonce)
      await waitFor(
        () => node.logs.filter((line) => line.includes('STUN probe →')).length >= 2,
        `stunKeepFreshMs=${String(invalid)} keep-fresh settled`,
      )
    } finally {
      await cleanup.run()
    }
  }
})

test('onDirectLost: 12 peers losing direct in one tick coalesce forced STUN, honor cooldown, and probe again after it expires', async (t) => {
  const PEER_COUNT = 12
  const keepAliveMs = 2_000
  const gateway = await startFakeWsGateway()
  const stunListener = await startProbeListener()
  const clock = manualClock()
  const cleanup = createCleanupStack(t)
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-multi-loss-'))
  cleanup.rmTempDir(home)
  const stateFile = path.join(home, 'a-state.json')
  const identityA = ensurePeerIdentity(stateFile)
  const engineSocket = await openUdp()
  const fenceSocket = await openUdp()
  const fencePort = fenceSocket.address().port
  const peerEntries = []
  for (let i = 0; i < PEER_COUNT; i++) {
    const sock = await openUdp()
    const baseGate = makeGate(sock)
    baseGate.dropFirstPing = false
    baseGate.pongDelayMs = 0
    // Make dropAll bidirectional for this outage test so engine keepalive PINGs
    // cannot keep a peer direct while the engine has already dropped to idle.
    const gate = {
      ...baseGate,
      get dropAll() { return baseGate.dropAll },
      set dropAll(value) { baseGate.dropAll = value },
      on(event, listener) {
        if (event !== 'message') return baseGate.on(event, listener)
        return baseGate.on('message', (buf, rinfo) => {
          if (baseGate.dropAll) return
          listener(buf, rinfo)
        })
      },
    }
    const identity = generatePeerIdentity()
    const manager = new PeerPunchManager({
      networkId: NET_ID,
      identity,
      socket: gate,
      clock,
      keepAliveMs,
      keepAliveLostFrames: 1,
      reprobeInitialDelaysMs: [60_000, 60_000],
      reprobeIntervalMs: 60_000,
      fastConfirmDelayMs: 0,
      enableIpv6: false,
    })
    await manager.ready()
    peerEntries.push({ sock, gate, identity, manager })
  }
  const peerPorts = new Set(peerEntries.map((peer) => peer.sock.address().port))
  // Gate engineSocket only for peer ports so STUN traffic on stunListener.port
  // remains unobstructed during outages, while preserving listenerCount('message').
  const engineMessageListeners = new Map()
  const recordMessageWrapper = (listener, wrapped) => {
    let list = engineMessageListeners.get(listener)
    if (!list) {
      list = []
      engineMessageListeners.set(listener, list)
    }
    list.push(wrapped)
  }
  const removeMessageWrapper = (listener, targetWrapped) => {
    const list = engineMessageListeners.get(listener)
    if (!list || list.length === 0) return null
    let wrapped = null
    if (targetWrapped) {
      const idx = list.indexOf(targetWrapped)
      if (idx >= 0) wrapped = list.splice(idx, 1)[0]
    } else {
      wrapped = list.pop()
    }
    if (list.length === 0) engineMessageListeners.delete(listener)
    return wrapped
  }
  let dropPeers = false
  const engineGate = {
    get dropPeers() { return dropPeers },
    set dropPeers(value) { dropPeers = Boolean(value) },
    send(...args) {
      const [, a1, a2, a3] = args
      const hasOffsetAndLength = typeof a2 === 'number'
      const targetPort = hasOffsetAndLength ? a3 : a1
      const callback = typeof args[args.length - 1] === 'function' ? args[args.length - 1] : undefined
      if (dropPeers && peerPorts.has(targetPort)) {
        if (typeof callback === 'function') callback(null)
        return
      }
      return engineSocket.send(...args)
    },
    on(event, listener) {
      if (event !== 'message') return engineSocket.on(event, listener)
      const wrapped = (buf, rinfo) => {
        if (rinfo.port === fencePort) return
        if (dropPeers && peerPorts.has(rinfo.port)) return
        listener(buf, rinfo)
      }
      recordMessageWrapper(listener, wrapped)
      engineSocket.on('message', wrapped)
      return engineGate
    },
    once(event, listener) {
      if (event !== 'message') return engineSocket.once(event, listener)
      const wrapped = (buf, rinfo) => {
        if (rinfo.port === fencePort) return
        if (dropPeers && peerPorts.has(rinfo.port)) return
        removeMessageWrapper(listener, wrapped)
        engineSocket.removeListener('message', wrapped)
        listener(buf, rinfo)
      }
      recordMessageWrapper(listener, wrapped)
      engineSocket.on('message', wrapped)
      return engineGate
    },
    removeListener(event, listener) {
      if (event !== 'message') return engineSocket.removeListener(event, listener)
      const wrapped = removeMessageWrapper(listener)
      engineSocket.removeListener('message', wrapped ?? listener)
      return engineGate
    },
    off(event, listener) {
      return engineGate.removeListener(event, listener)
    },
    listenerCount: (...args) => engineSocket.listenerCount(...args),
    address: () => engineSocket.address(),
    unref: () => engineSocket.unref(),
    ref: () => engineSocket.ref(),
    bind: (...args) => engineSocket.bind(...args),
    close: (...args) => engineSocket.close(...args),
    setRecvBufferSize: (...args) => engineSocket.setRecvBufferSize(...args),
    setSendBufferSize: (...args) => engineSocket.setSendBufferSize(...args),
    getRecvBufferSize: () => engineSocket.getRecvBufferSize(),
    getSendBufferSize: () => engineSocket.getSendBufferSize(),
  }
  gateway.welcome = authorizedWelcome({
    stun: { primaryPort: stunListener.port, altPort: null },
    peers: peerEntries.map((peer, index) => ({
      nodeId: peer.identity.nodeId,
      publicKeyHex: peer.identity.publicKeyHex,
      name: `peer-${index}`,
      lanEndpoints: [endpointOf(peer.sock)],
      reflexiveEndpoint: null,
      connSeq: 1,
    })),
  })
  const logs = []
  const engine = createPeerEngine({
    stateFile,
    identity: identityA,
    relayPool: fakePool(),
    relayHandler: () => undefined,
    relaySecret: () => 'test',
    serverName: () => 'node-A',
    udpSocket: engineGate,
    clock,
    stunProbeTimeoutMs: 500,
    directMaxRttMs: () => 0,
    punch: {
      punchIntervalMs: 10,
      punchRounds: 10,
      punchWindowMs: 500,
      keepAliveMs,
      keepAliveLostFrames: 1,
      reprobeInitialDelaysMs: [100, 200],
      reprobeIntervalMs: 400,
      fastConfirmDelayMs: 0,
      enableIpv6: false,
    },
    log: (line) => logs.push(line),
  })
  const warnings = []
  const onWarning = (warning) => warnings.push(warning)
  process.on('warning', onWarning)
  cleanup.add(async () => {
    process.removeListener('warning', onWarning)
    const closing = peerEntries.map((peer) => waitClose(peer.sock))
    const engineClosing = waitClose(engineSocket)
    const fenceClosing = waitClose(fenceSocket)
    for (const peer of peerEntries) peer.manager.close()
    engine.stop()
    fenceSocket.close()
    await Promise.all([...closing, engineClosing, fenceClosing])
    await stunListener.close()
    await gateway.close()
  })
  writePeerNetwork(stateFile, {
    gatewayWsUrl: `ws://127.0.0.1:${gateway.port}`,
    gatewayHttpOrigin: `http://127.0.0.1:${gateway.port}`,
    networkId: NET_ID,
    joinedAt: 1,
  })
  engine.resumeFromState()
  await waitFor(
    () => engine.status().gatewayState === 'authorized' && engine.status().peers.length === PEER_COUNT,
    'authorized with 12 peers',
  )
  const engineEndpoint = endpointOf(engineSocket)
  for (const peer of peerEntries) {
    peer.manager.beginPunch({
      peerNodeId: identityA.nodeId,
      peerPublicKeyHex: identityA.publicKeyHex,
      lanEndpoints: [engineEndpoint],
    })
  }
  await waitFor(
    () => engine.status().peers.filter((peer) => peer.path === 'lan').length === PEER_COUNT,
    'all 12 peers direct',
  )
  const stunProbeLogs = () => logs.filter((line) => line.startsWith('peer engine: STUN probe →'))
  await waitFor(() => stunListener.packets.length >= 1, 'initial STUN probe')
  stunListener.replyNonce(stunListener.packets[0].parsed.nonce)
  await waitFor(
    () => engineSocket.listenerCount('message') === 1
      && (stunProbeLogs().length >= 1 || engine.status().stunProbeStatus === 'error'),
    'initial STUN probe settled',
  )
  const baselineMessages = engineSocket.listenerCount('message')
  const directPeers = new Set()
  const syncDirectPeersFromLogs = () => {
    directPeers.clear()
    for (const line of logs) {
      const readyMatch = line.match(/peer engine: direct ready ([0-9a-f]+)/)
      if (readyMatch) directPeers.add(readyMatch[1])
      const lostMatch = line.match(/peer engine: direct lost ([0-9a-f]+)/)
      if (lostMatch) directPeers.delete(lostMatch[1])
    }
    return directPeers.size
  }
  const directLostCount = () => logs.filter((line) => line.includes('direct lost')).length
  const waitAllPeersDirectBothSides = async (label) => {
    const allDirect = () => syncDirectPeersFromLogs() === PEER_COUNT
      && peerEntries.every((peer) => peer.manager.peerState(identityA.nodeId)?.state === 'direct')
    const deadline = Date.now() + 5000
    let retries = 0
    let lastNudgeAt = Date.now()
    while (Date.now() < deadline) {
      if (allDirect()) return
      await sleep(5)
      if (!allDirect() && retries < 8 && Date.now() - lastNudgeAt >= 50) {
        retries += 1
        lastNudgeAt = Date.now()
        clock.advance(10)
      }
    }
    assert.ok(allDirect(), `${label} within 5000ms`)
  }

  const setOutage = (active) => {
    engineGate.dropPeers = active
    for (const peer of peerEntries) peer.gate.dropAll = active
  }
  let fenceSeq = 0
  const drainSocketLoopback = (sock) => new Promise((resolve, reject) => {
    const token = Buffer.from(`zr-fence-${++fenceSeq}`)
    const port = sock.address().port
    const onMessage = (buf, rinfo) => {
      if (rinfo.port === fencePort && buf.equals(token)) {
        clearTimeout(timer)
        sock.removeListener('message', onMessage)
        resolve()
      }
    }
    const timer = setTimeout(() => {
      sock.removeListener('message', onMessage)
      reject(new Error(`loopback fence datagram timed out on port ${port}`))
    }, 2000)
    sock.on('message', onMessage)
    fenceSocket.send(token, port, '127.0.0.1', (err) => {
      if (err) {
        clearTimeout(timer)
        sock.removeListener('message', onMessage)
        reject(err)
      }
    })
  })
  const drainOutageQueues = async () => {
    await Promise.all([
      drainSocketLoopback(engineSocket),
      ...peerEntries.map((peer) => drainSocketLoopback(peer.sock)),
    ])
  }

  // All 12 direct sessions lose keepalive in the same synchronous clock advance.
  setOutage(true)
  await drainOutageQueues()
  const stunBeforeLoss = stunListener.packets.length
  const stunLogsBeforeLoss = stunProbeLogs().length
  const stunFailuresBeforeLoss = engine.status().punchCounters.stunFailures
  clock.advance(keepAliveMs)
  assert.equal(directLostCount(), PEER_COUNT, 'all 12 peers reported direct loss in one tick')
  assert.equal(engineSocket.listenerCount('message'), baselineMessages + 1, 'exactly one STUN probe listener attached')
  await waitFor(() => stunListener.packets.length === stunBeforeLoss + 1, 'coalesced loss STUN probe')
  stunListener.replyNonce(stunListener.packets.at(-1).parsed.nonce)
  await waitFor(
    () => engineSocket.listenerCount('message') === baselineMessages
      && (stunProbeLogs().length === stunLogsBeforeLoss + 1 || engine.status().stunProbeStatus === 'error'),
    'loss STUN probe settled',
  )
  assert.equal(engine.status().stunProbeStatus, 'ok', 'loss STUN probe reply passed through engineGate')
  assert.equal(engine.status().punchCounters.stunFailures, stunFailuresBeforeLoss, 'loss STUN probe recorded no failures during outage')
  assert.match(stunProbeLogs().at(-1) ?? '', /reflexive=yes, status=ok/, 'loss STUN probe log confirmed reply during outage')
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(
    warnings.filter((warning) => warning.name === 'MaxListenersExceededWarning').length,
    0,
    'no MaxListenersExceededWarning',
  )
  assert.equal(stunListener.packets.length, stunBeforeLoss + 1, 'exactly one STUN probe for N simultaneous losses')

  // Second outage inside the 2.5s cooldown (loss < t=4500 vs last probe at t=2000) must stay silent.
  setOutage(false)
  clock.advance(100)
  await waitAllPeersDirectBothSides('all 12 peers re-established direct at t=2100')
  setOutage(true)
  await drainOutageQueues()
  const lostBeforeSecond = directLostCount()
  const stunBeforeSecondLoss = stunListener.packets.length
  clock.advance(keepAliveMs)
  assert.ok(clock.now() < 4_500, `second outage at t=${clock.now()} must stay inside 2500ms cooldown`)
  assert.ok(directLostCount() >= lostBeforeSecond + PEER_COUNT, 'all 12 peers lost direct again inside cooldown')
  assert.equal(engineSocket.listenerCount('message'), baselineMessages, 'cooldown suppresses STUN probe')
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(stunListener.packets.length, stunBeforeSecondLoss, 'no STUN probe during cooldown')

  // Re-establish, let the 2.5s cooldown expire past t=4500, then lose direct again.
  setOutage(false)
  clock.advance(100)
  await waitAllPeersDirectBothSides('all 12 peers re-established direct at t=4200')
  if (clock.now() < 4_500) clock.advance(4_500 - clock.now())
  setOutage(true)
  await drainOutageQueues()
  const lostBeforeThird = directLostCount()
  const stunBeforeThirdLoss = stunListener.packets.length
  const stunLogsBeforeThirdLoss = stunProbeLogs().length
  const stunFailuresBeforeThirdLoss = engine.status().punchCounters.stunFailures
  clock.advance(keepAliveMs)
  assert.ok(directLostCount() >= lostBeforeThird + PEER_COUNT, 'all 12 peers lost direct after cooldown')
  assert.equal(engineSocket.listenerCount('message'), baselineMessages + 1, 'post-cooldown loss sends one STUN probe')
  await waitFor(() => stunListener.packets.length === stunBeforeThirdLoss + 1, 'STUN probe resumes after cooldown expires')
  stunListener.replyNonce(stunListener.packets.at(-1).parsed.nonce)
  await waitFor(
    () => engineSocket.listenerCount('message') === baselineMessages
      && (stunProbeLogs().length === stunLogsBeforeThirdLoss + 1 || engine.status().stunProbeStatus === 'error'),
    'post-cooldown STUN probe settled',
  )
  assert.equal(engine.status().stunProbeStatus, 'ok', 'post-cooldown STUN probe reply passed through engineGate')
  assert.equal(engine.status().punchCounters.stunFailures, stunFailuresBeforeThirdLoss, 'post-cooldown STUN probe recorded no failures during outage')
  assert.match(stunProbeLogs().at(-1) ?? '', /reflexive=yes, status=ok/, 'post-cooldown STUN probe log confirmed reply during outage')
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(
    warnings.filter((warning) => warning.name === 'MaxListenersExceededWarning').length,
    0,
    'no MaxListenersExceededWarning across loss cycles',
  )
})

test('single 15s outage escalates relayHoldStep once (30s) instead of twice (60s); second outage escalates to 60s', async (t) => {
  const env = await buildRttPair(t, { cap: 300 })
  await env.waitReady()
  await env.sample(40)
  await env.sample(40)
  assert.equal(env.peerOf().path, 'lan')

  // First 15s outage: 2 missed pings -> demoteDirect (step 0 -> 1, 30s hold), then onDirectLost (must NOT escalate to 60s)
  const outage1Start = env.clock.now()
  env.gateB.dropAll = true
  await env.drain(14_000)
  await env.waitLost()
  assert.equal(env.peerOf().path, 'relay')

  // Restore UDP; peer must stay relay during the 30s hold, then recover well before 60s
  env.gateB.dropAll = false
  env.gateB.dropFirstPing = true
  env.logs.length = 0
  env.clock.advance(5_000)
  await env.waitReady()
  assert.equal(env.peerOf().path, 'relay')

  while (env.clock.now() + KEEPALIVE_MS + 100 < outage1Start + 2 * KEEPALIVE_MS + 29_000) {
    await env.sample(40)
    assert.equal(env.peerOf().path, 'relay', 'must stay relay during 30s base hold')
  }
  while (env.clock.now() < outage1Start + 2 * KEEPALIVE_MS + 32_000) {
    await env.sample(40)
  }
  if (env.peerOf().path !== 'lan') await env.sample(40)
  if (env.peerOf().path !== 'lan') await env.sample(40)
  assert.equal(env.peerOf().path, 'lan', 'must recover after single 30s hold, not 60s')

  // Second distinct outage before 120s stable reset -> step 1 -> 2, 60s hold
  await env.sample(2000)
  await env.sample(2000)
  const outage2DemoteAt = env.clock.now()
  assert.equal(env.peerOf().path, 'relay')
  while (env.clock.now() + KEEPALIVE_MS + 100 < outage2DemoteAt + 59_000) {
    await env.sample(40)
    assert.equal(env.peerOf().path, 'relay', 'second outage must hold for 60s (step 1)')
  }
  while (env.clock.now() < outage2DemoteAt + 61_000) {
    await env.sample(40)
  }
  if (env.peerOf().path !== 'lan') await env.sample(40)
  if (env.peerOf().path !== 'lan') await env.sample(40)
  assert.equal(env.peerOf().path, 'lan', 'second outage recovers after 60s hold')
})

test('reprobePunch clears active peerRelayHoldUntil and relayHoldStep so healthy RTT samples promote immediately', async (t) => {
  const env = await buildRttPair(t, { cap: 300 })
  await env.waitReady()
  await env.sample(40)
  await env.sample(40)
  assert.equal(env.peerOf().path, 'lan')

  // Demote to relay (30s hold active, relayHoldStep = 1)
  await env.sample(2000)
  await env.sample(2000)
  const demotedAt = env.clock.now()
  assert.equal(env.peerOf().path, 'relay')

  // Healthy sample while hold is active stays on relay
  await env.sample(40)
  assert.equal(env.peerOf().path, 'relay', 'healthy sample stays relay while hold is active')

  // Manual reprobePunch resets peerRelayHoldUntil, relayHoldStep, and directGoodStreak
  env.engine.reprobePunch()
  await env.sample(40)
  await env.sample(40)
  assert.ok(env.clock.now() < demotedAt + 25_000, 'promoted well before original 30s hold would expire')
  assert.equal(env.peerOf().path, 'lan', 'reprobePunch allows immediate promotion on healthy RTT samples')

  // Because relayHoldStep was reset to 0, a subsequent demotion starts back at 30s base hold (not 60s)
  await env.sample(2000)
  await env.sample(2000)
  const redemotedAt = env.clock.now()
  assert.equal(env.peerOf().path, 'relay')
  while (env.clock.now() < redemotedAt + 31_000) {
    await env.sample(40)
  }
  if (env.peerOf().path !== 'lan') await env.sample(40)
  if (env.peerOf().path !== 'lan') await env.sample(40)
  assert.equal(env.peerOf().path, 'lan', 'relayHoldStep reset to 0 after reprobePunch')
})

test('punch-coordinate honors startAfterMs via injected clock, clamps upper bound, and cancels superseded/dropped timers', async (t) => {
  const cleanup = createCleanupStack(t)
  const clock = manualClock()
  const gateway = await startFakeWsGateway({ challenge: true })
  gateway.welcome = authorizedWelcome()
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-punch-start-after-'))
  cleanup.rmTempDir(home)
  const stateFile = path.join(home, 'zen-remote-state.json')
  const identity = ensurePeerIdentity(stateFile)
  writePeerNetwork(stateFile, {
    gatewayWsUrl: `ws://127.0.0.1:${gateway.port}`,
    gatewayHttpOrigin: `http://127.0.0.1:${gateway.port}`,
    networkId: NET_ID,
    joinedAt: 1,
  })
  const sock = await openUdp()
  const logs = []
  const engine = createPeerEngine({
    stateFile,
    identity,
    relayPool: fakePool(),
    relayHandler: () => undefined,
    relaySecret: () => 'test',
    serverName: () => 'start-after-node',
    udpSocket: sock,
    udpProbe: null,
    clock,
    log: (line) => logs.push(line),
  })
  cleanup.add(async () => {
    engine.stop()
    await gateway.close()
    try { sock.close() } catch {}
  })
  engine.resumeFromState()
  await waitFor(() => engine.status().gatewayState === 'authorized', 'node authorized')

  const peer1 = generatePeerIdentity()
  const peer2 = generatePeerIdentity()
  const peer3 = generatePeerIdentity()
  const peer4 = generatePeerIdentity()

  // 1. Delays announcePeer/beginPunch by startAfterMs via injected clock.
  const beforePeer1 = clock.pendingCount()
  gateway.send({
    type: 'punch-coordinate',
    peerNodeId: peer1.nodeId,
    publicKeyHex: peer1.publicKeyHex,
    lanEndpoints: ['198.51.100.11:5000'],
    reflexiveEndpoint: null,
    startAfterMs: 120,
  })
  await waitFor(() => clock.pendingCount() > beforePeer1, 'startAfterMs timer armed')
  clock.advance(119)
  assert.equal(engine.status().peers.some((p) => p.nodeId === peer1.nodeId), false, 'does not fire before startAfterMs')
  clock.advance(1)
  assert.equal(engine.status().peers.some((p) => p.nodeId === peer1.nodeId), true, 'fires at startAfterMs')

  // 2. Clamps excessively large startAfterMs to the safe upper bound (2000ms).
  const beforePeer2 = clock.pendingCount()
  const peer2Due = clock.now() + 2000
  gateway.send({
    type: 'punch-coordinate',
    peerNodeId: peer2.nodeId,
    publicKeyHex: peer2.publicKeyHex,
    lanEndpoints: ['198.51.100.12:5000'],
    reflexiveEndpoint: null,
    startAfterMs: 999_999,
  })
  await waitFor(
    () => clock.pendingCount() > beforePeer2 && clock.pendingTimes().includes(peer2Due),
    'clamped startAfterMs timer armed at 2000ms',
  )
  assert.equal(clock.pendingTimes().includes(clock.now() + 999_999), false, 'oversized delay is not armed raw')
  clock.advance(1999)
  assert.equal(engine.status().peers.some((p) => p.nodeId === peer2.nodeId), false, 'clamped timer has not fired at 1999ms')
  clock.advance(1)
  assert.equal(engine.status().peers.some((p) => p.nodeId === peer2.nodeId), true, 'clamped timer fires at 2000ms')

  // 3. Superseding punch-coordinate replaces the earlier pending timer.
  logs.length = 0
  const supersededDue = clock.now() + 150
  gateway.send({
    type: 'punch-coordinate',
    peerNodeId: peer1.nodeId,
    publicKeyHex: peer1.publicKeyHex,
    lanEndpoints: ['198.51.100.11:5000'],
    reflexiveEndpoint: '203.0.113.10:4001',
    startAfterMs: 150,
  })
  await waitFor(() => clock.pendingTimes().includes(supersededDue), 'first delayed punch timer armed')
  clock.advance(50)
  const replacementDue = clock.now() + 150
  gateway.send({
    type: 'punch-coordinate',
    peerNodeId: peer1.nodeId,
    publicKeyHex: peer1.publicKeyHex,
    lanEndpoints: ['198.51.100.11:5000'],
    reflexiveEndpoint: '203.0.113.10:4002',
    startAfterMs: 150,
  })
  await waitFor(
    () => clock.pendingTimes().includes(replacementDue) && !clock.pendingTimes().includes(supersededDue),
    'replacement delayed punch timer armed and old one cleared',
  )
  clock.advance(100)
  assert.equal(
    logs.some((l) => l.includes(`beginPunch(${peer1.nodeId})`)),
    false,
    'superseded timer must not fire at old deadline',
  )
  clock.advance(50)
  assert.equal(
    logs.filter((l) => l.includes(`beginPunch(${peer1.nodeId})`)).length,
    1,
    'only the latest punch-coordinate fires at its deadline',
  )

  // 4. peer-left cancels a pending delayed punch-coordinate timer.
  const peer3Due = clock.now() + 150
  gateway.send({
    type: 'punch-coordinate',
    peerNodeId: peer3.nodeId,
    publicKeyHex: peer3.publicKeyHex,
    lanEndpoints: ['198.51.100.13:5000'],
    reflexiveEndpoint: null,
    startAfterMs: 150,
  })
  await waitFor(() => clock.pendingTimes().includes(peer3Due), 'peer3 delayed punch timer armed')
  gateway.send({ type: 'peer-left', nodeId: peer3.nodeId })
  await waitFor(() => !clock.pendingTimes().includes(peer3Due), 'peer-left cleared pending timer handle')
  clock.advance(200)
  assert.equal(engine.status().peers.some((p) => p.nodeId === peer3.nodeId), false, 'peer-left cancelled pending timer')

  // 5. forceRelay=true cancels pending delayed punch-coordinate timers.
  const peer4Due = clock.now() + 150
  gateway.send({
    type: 'punch-coordinate',
    peerNodeId: peer4.nodeId,
    publicKeyHex: peer4.publicKeyHex,
    lanEndpoints: ['198.51.100.14:5000'],
    reflexiveEndpoint: null,
    startAfterMs: 150,
  })
  await waitFor(() => clock.pendingTimes().includes(peer4Due), 'peer4 delayed punch timer armed')
  gateway.send({ type: 'network-updated', networkId: NET_ID, forceRelay: true })
  await waitFor(() => engine.status().forceRelay === true, 'forceRelay enabled')
  await waitFor(() => !clock.pendingTimes().includes(peer4Due), 'forceRelay cleared pending timer handle')
  clock.advance(200)
  assert.equal(engine.status().peers.some((p) => p.nodeId === peer4.nodeId), false, 'forceRelay cancelled pending timer')

  // 6. stop() cancels pending delayed punch-coordinate timers cleanly.
  gateway.send({ type: 'network-updated', networkId: NET_ID, forceRelay: false })
  await waitFor(() => engine.status().forceRelay === false, 'forceRelay disabled')
  const stopDue = clock.now() + 150
  gateway.send({
    type: 'punch-coordinate',
    peerNodeId: peer4.nodeId,
    publicKeyHex: peer4.publicKeyHex,
    lanEndpoints: ['198.51.100.14:5000'],
    reflexiveEndpoint: null,
    startAfterMs: 150,
  })
  await waitFor(() => clock.pendingTimes().includes(stopDue), 'stop test delayed punch timer armed')
  engine.stop()
  assert.equal(clock.pendingTimes().includes(stopDue), false, 'stop() cleared pending timer handle')
  clock.advance(500)
  assert.equal(engine.status().peers.length, 0, 'stop() cleared all pending punch timers')
})

test('delayed STUN (>500ms) WAN simulation: symmetric punch-coordinate with startAfterMs completes direct UDP without fallback', async (t) => {
  const clockA = manualClock()
  const clockB = manualClock()
  const gwA = await startFakeWsGateway({ challenge: true })
  const gwB = await startFakeWsGateway({ challenge: true })
  gwA.welcome = authorizedWelcome({ peerDirectMaxRttMs: 0 })
  gwB.welcome = authorizedWelcome({ peerDirectMaxRttMs: 0 })

  const cleanup = createCleanupStack(t)
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-delayed-stun-wan-'))
  cleanup.rmTempDir(home)
  const stateA = path.join(home, 'a-state.json')
  const stateB = path.join(home, 'b-state.json')
  const idA = ensurePeerIdentity(stateA)
  const idB = ensurePeerIdentity(stateB)
  writePeerNetwork(stateA, {
    gatewayWsUrl: `ws://127.0.0.1:${gwA.port}`,
    gatewayHttpOrigin: `http://127.0.0.1:${gwA.port}`,
    networkId: NET_ID,
    joinedAt: 1,
  })
  writePeerNetwork(stateB, {
    gatewayWsUrl: `ws://127.0.0.1:${gwB.port}`,
    gatewayHttpOrigin: `http://127.0.0.1:${gwB.port}`,
    networkId: NET_ID,
    joinedAt: 1,
  })

  const sockA = await openUdp()
  const sockB = await openUdp()
  const logsA = []
  const logsB = []
  const engineA = createPeerEngine({
    stateFile: stateA,
    identity: idA,
    relayPool: fakePool(),
    relayHandler: () => undefined,
    relaySecret: () => 'test',
    serverName: () => 'wan-a',
    udpSocket: sockA,
    udpProbe: null,
    clock: clockA,
    punch: { punchIntervalMs: 100, punchRounds: 10, punchWindowMs: 1000 },
    log: (line) => logsA.push(line),
  })
  const engineB = createPeerEngine({
    stateFile: stateB,
    identity: idB,
    relayPool: fakePool(),
    relayHandler: () => undefined,
    relaySecret: () => 'test',
    serverName: () => 'wan-b',
    udpSocket: sockB,
    udpProbe: null,
    clock: clockB,
    punch: { punchIntervalMs: 100, punchRounds: 10, punchWindowMs: 1000 },
    log: (line) => logsB.push(line),
  })
  cleanup.add(async () => {
    engineA.stop()
    engineB.stop()
    await Promise.all([gwA.close(), gwB.close()])
    try { sockA.close() } catch {}
    try { sockB.close() } catch {}
  })
  engineA.resumeFromState()
  engineB.resumeFromState()

  await waitFor(
    () => engineA.status().gatewayState === 'authorized' && engineB.status().gatewayState === 'authorized',
    'both WAN peers authorized',
  )

  // Initial join: both WAN peers receive unreachable LAN endpoints and null reflexiveEndpoint.
  gwA.send({
    type: 'peer-joined',
    nodeId: idB.nodeId,
    publicKeyHex: idB.publicKeyHex,
    name: 'wan-b',
    lanEndpoints: ['198.51.100.2:5500'],
    reflexiveEndpoint: null,
    connSeq: 1,
  })
  gwB.send({
    type: 'peer-joined',
    nodeId: idA.nodeId,
    publicKeyHex: idA.publicKeyHex,
    name: 'wan-a',
    lanEndpoints: ['198.51.100.1:5500'],
    reflexiveEndpoint: null,
    connSeq: 1,
  })
  await waitFor(
    () => logsA.some((l) => l.includes(`beginPunch(${idB.nodeId})`))
      && logsB.some((l) => l.includes(`beginPunch(${idA.nodeId})`)),
    'both peers started initial LAN punch',
  )

  // Simulate delayed STUN taking 650ms (>500ms) while initial LAN probes exhaust 6 rounds.
  clockA.advance(650)
  clockB.advance(650)
  assert.equal(logsA.some((l) => l.includes('punch fallback')), false, 'A has not fallen back at 650ms')
  assert.equal(logsB.some((l) => l.includes('punch fallback')), false, 'B has not fallen back at 650ms')

  // Gateway sends symmetric punch-coordinate with real reflexive endpoints and matching startAfterMs: 20.
  const dueA = clockA.now() + 20
  const dueB = clockB.now() + 20
  const beforeA = clockA.pendingCount()
  const beforeB = clockB.pendingCount()
  gwA.send({
    type: 'punch-coordinate',
    peerNodeId: idB.nodeId,
    publicKeyHex: idB.publicKeyHex,
    lanEndpoints: ['198.51.100.2:5500'],
    reflexiveEndpoint: endpointOf(sockB),
    connSeq: 1,
    startAfterMs: 20,
  })
  gwB.send({
    type: 'punch-coordinate',
    peerNodeId: idA.nodeId,
    publicKeyHex: idA.publicKeyHex,
    lanEndpoints: ['198.51.100.1:5500'],
    reflexiveEndpoint: endpointOf(sockA),
    connSeq: 1,
    startAfterMs: 20,
  })
  await waitFor(
    () => clockA.pendingCount() > beforeA && clockA.pendingTimes().includes(dueA)
      && clockB.pendingCount() > beforeB && clockB.pendingTimes().includes(dueB),
    'both delayed WAN punch timers armed',
  )

  // Both wait for startAfterMs (20ms) and launch synchronized punch windows.
  clockA.advance(20)
  clockB.advance(20)

  await waitFor(() => {
    const pA = engineA.status().peers.find((p) => p.nodeId === idB.nodeId)
    const pB = engineB.status().peers.find((p) => p.nodeId === idA.nodeId)
    return (pA?.path === 'lan' || pA?.path === 'p2p') && (pB?.path === 'lan' || pB?.path === 'p2p')
  }, 'both WAN peers established direct UDP path')

  // Advance past the original 1000ms punch window and verify neither peer ever hit onPunchFallback.
  clockA.advance(500)
  clockB.advance(500)
  assert.equal(logsA.some((l) => l.includes('punch fallback')), false, 'A completed direct UDP without fallback')
  assert.equal(logsB.some((l) => l.includes('punch fallback')), false, 'B completed direct UDP without fallback')
})

async function startStrideSpyEngine(t, welcome) {
  const gateway = await startFakeWsGateway({ challenge: true })
  gateway.welcome = welcome
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-stride-spy-'))
  const stateFile = path.join(home, 'zen-remote-state.json')
  const identity = ensurePeerIdentity(stateFile)
  writePeerNetwork(stateFile, {
    gatewayWsUrl: `ws://127.0.0.1:${gateway.port}`,
    gatewayHttpOrigin: `http://127.0.0.1:${gateway.port}`,
    networkId: randomHex(8),
    joinedAt: 1,
  })
  const clock = manualClock()
  const logs = []
  const sentPorts = []
  const spySocket = dgram.createSocket('udp4')
  await new Promise((resolve, reject) => {
    spySocket.once('error', reject)
    spySocket.bind(0, '127.0.0.1', resolve)
  })
  const origSend = spySocket.send.bind(spySocket)
  spySocket.send = (buf, port, host, ...rest) => {
    sentPorts.push({ at: clock.now(), host, port })
    return origSend(buf, port, host, ...rest)
  }
  const engine = createPeerEngine({
    stateFile,
    identity,
    relayPool: fakePool(),
    relayHandler: () => undefined,
    relaySecret: () => 'test',
    serverName: () => 'stride-spy-node',
    udpSocket: spySocket,
    udpProbe: null,
    clock,
    wsReconnectBaseMs: 60_000,
    punch: { punchIntervalMs: 100, punchRounds: 10, punchWindowMs: 1_000 },
    log: (line) => logs.push(line),
  })
  t.after(async () => {
    engine.stop()
    try { spySocket.close() } catch {}
    await gateway.close()
    fs.rmSync(home, { recursive: true, force: true })
  })
  engine.resumeFromState()
  await waitFor(() => engine.status().gatewayState === 'authorized', 'stride spy engine authorized')
  return { gateway, engine, clock, logs, sentPorts }
}

async function startManualClockEngine(tOrCleanup, options = {}) {
  const clock = manualClock()
  const gateway = await startFakeWsGateway({ challenge: true })
  gateway.welcome = options.welcome ?? authorizedWelcome()
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-peer-manual-'))
  const stateFile = path.join(home, 'zen-remote-state.json')
  const identity = ensurePeerIdentity(stateFile)
  writePeerNetwork(stateFile, {
    gatewayWsUrl: `ws://127.0.0.1:${gateway.port}`,
    gatewayHttpOrigin: `http://127.0.0.1:${gateway.port}`,
    networkId: NET_ID,
    joinedAt: 1,
  })
  const sock = await openUdp()
  const logs = []
  const pool = fakePool()
  const engine = createPeerEngine({
    stateFile,
    identity,
    relayPool: pool,
    relayHandler: () => undefined,
    relaySecret: () => 'test',
    serverName: () => 'manual-clock-node',
    udpSocket: sock,
    udpProbe: null,
    clock,
    wsReconnectBaseMs: options.wsReconnectBaseMs ?? 60_000,
    punch: { punchIntervalMs: 100, punchRounds: 10, punchWindowMs: 1000 },
    log: (line) => logs.push(line),
  })
  if (typeof tOrCleanup?.rmTempDir === 'function') {
    tOrCleanup.rmTempDir(home)
    tOrCleanup.add(async () => {
      engine.stop()
      await gateway.close()
      try { sock.close() } catch {}
    })
  } else {
    tOrCleanup.after(async () => {
      engine.stop()
      await gateway.close()
      try { sock.close() } catch {}
      fs.rmSync(home, { recursive: true, force: true })
    })
  }
  engine.resumeFromState()
  await waitFor(() => engine.status().gatewayState === 'authorized', 'manual-clock engine authorized')
  return { clock, gateway, engine, logs, pool, sock, stateFile, identity }
}

async function openPacketSink(tOrCleanup) {
  const socket = await openUdp()
  const packets = []
  socket.on('message', (buf) => {
    try { packets.push(JSON.parse(buf.toString('utf8'))) } catch {}
  })
  const closeSink = async () => {
    const closed = new Promise((resolve) => socket.once('close', resolve))
    try {
      socket.close()
    } catch {
      return
    }
    await closed
  }
  if (typeof tOrCleanup?.add === 'function') {
    tOrCleanup.add(closeSink)
  } else {
    tOrCleanup.after(closeSink)
  }
  return { socket, endpoint: endpointOf(socket), packets }
}

async function armDelayedCoordinate(gateway, clock, peer, startAfterMs = 137, extra = {}) {
  const due = clock.now() + startAfterMs
  gateway.send({
    type: 'punch-coordinate',
    peerNodeId: peer.nodeId,
    publicKeyHex: peer.publicKeyHex,
    lanEndpoints: ['198.51.100.10:5000'],
    reflexiveEndpoint: null,
    connSeq: 1,
    startAfterMs,
    ...extra,
  })
  await waitFor(() => clock.pendingTimes().includes(due), `delayed punch-coordinate timer armed at ${due}`)
  return due
}

async function cancelDelayedBy(t, env, peer, startAfterMs, action, label, extra = {}) {
  const due = await armDelayedCoordinate(env.gateway, env.clock, peer, startAfterMs, extra)
  const pending = action()
  if (pending !== undefined && typeof pending.then === 'function') await pending
  await waitFor(() => !env.clock.pendingTimes().includes(due), `${label}: delayed timer handle cleared`)
  env.clock.advance(startAfterMs + 25)
  assert.equal(env.engine.status().peers.some((p) => p.nodeId === peer.nodeId), false, `${label}: no ghost member`)
  assert.equal(env.pool.mounted.includes(peer.nodeId), false, `${label}: no ghost virtual mount`)
}

test('punch-coordinate invalid startAfterMs values execute synchronously without advancing the clock', async (t) => {
  const env = await startManualClockEngine(t)
  const invalidValues = [undefined, 0, -5, 'bad', Number.NaN]
  for (let i = 0; i < invalidValues.length; i += 1) {
    const peer = generatePeerIdentity()
    const value = invalidValues[i]
    const message = {
      type: 'punch-coordinate',
      peerNodeId: peer.nodeId,
      publicKeyHex: peer.publicKeyHex,
      lanEndpoints: [`198.51.100.${40 + i}:5000`],
      reflexiveEndpoint: null,
      connSeq: 1,
    }
    if (value !== undefined) message.startAfterMs = value
    env.gateway.send(message)
    await waitFor(
      () => env.logs.some((line) => line.includes(`beginPunch(${peer.nodeId})`)),
      `startAfterMs=${String(value)} applies synchronously`,
    )
    assert.equal(env.engine.status().peers.some((p) => p.nodeId === peer.nodeId), true)
  }
  assert.equal(env.clock.now(), 0, 'invalid delays never waited on the injected clock')
})

test('delayed reflexive punch-coordinate crossing the original window deadline preserves key/nonce and sends the first reflexive HELLO at t+startAfterMs', async (t) => {
  const cleanup = createCleanupStack(t)
  for (const [arrivalAt, expectedAt] of [[980, 1000], [990, 1010]]) {
    const lan = await openPacketSink(cleanup)
    const reflexive = await openPacketSink(cleanup)
    const env = await startManualClockEngine(cleanup)
    const peer = generatePeerIdentity()
    env.gateway.send({
      type: 'peer-joined',
      nodeId: peer.nodeId,
      publicKeyHex: peer.publicKeyHex,
      name: 'late-reflexive',
      lanEndpoints: [lan.endpoint],
      reflexiveEndpoint: null,
      connSeq: 1,
    })
    await waitFor(() => lan.packets.length >= 1, `initial LAN HELLO before t=${arrivalAt}`)
    const initial = lan.packets[0]
    assert.equal(initial.kind, 'zr-hello')

    env.clock.advance(arrivalAt)
    assert.equal(env.logs.some((l) => l.includes('punch fallback')), false, `no fallback before delayed coordinate at ${arrivalAt}`)
    const due = env.clock.now() + 20
    const before = env.clock.pendingCount()
    env.gateway.send({
      type: 'punch-coordinate',
      peerNodeId: peer.nodeId,
      publicKeyHex: peer.publicKeyHex,
      lanEndpoints: [lan.endpoint],
      reflexiveEndpoint: reflexive.endpoint,
      connSeq: 1,
      startAfterMs: 20,
    })
    await waitFor(
      () => env.clock.pendingCount() > before && env.clock.pendingTimes().includes(due),
      `delayed reflexive coordinate armed at ${due}`,
    )
    if (arrivalAt === 980) {
      env.clock.advance(20)
    } else {
      env.clock.advance(10)
      assert.equal(env.clock.now(), 1000)
      assert.equal(env.logs.some((l) => l.includes('punch fallback')), false, 'held window did not expire at the original deadline')
      assert.equal(reflexive.packets.length, 0, 'no reflexive HELLO before startAfterMs')
      env.clock.advance(10)
    }
    assert.equal(env.clock.now(), expectedAt)
    await waitFor(() => reflexive.packets.length >= 1, `first reflexive HELLO at t=${expectedAt}`)
    assert.equal(env.logs.some((l) => l.includes('punch fallback')), false, `no premature fallback for arrival at ${arrivalAt}`)
    const hello = reflexive.packets[0]
    assert.equal(hello.kind, 'zr-hello')
    assert.equal(hello.timestamp, expectedAt, `first reflexive HELLO sent exactly at t=${expectedAt}`)
    assert.equal(hello.nonce, initial.nonce, 'delayed window reset preserves the session nonce')
    assert.equal(hello.ephPubHex, initial.ephPubHex, 'delayed window reset preserves the ephemeral X25519 key')
  }
})

test('every non-authorized welcome status clears pending delayed punch-coordinate timers', async (t) => {
  for (const [status, expectedState] of [['pending', 'pending-approval'], ['mismatch', 'mismatch'], ['paused', 'paused']]) {
    const env = await startManualClockEngine(t)
    await cancelDelayedBy(
      t,
      env,
      generatePeerIdentity(),
      137,
      () => env.gateway.send({ type: 'welcome', status, maxPeers: 8, peers: [] }),
      `welcome ${status}`,
    )
    assert.equal(env.engine.status().gatewayState, expectedState)
  }
})

test('denied and paused control messages clear pending delayed punch-coordinate timers', async (t) => {
  const deniedEnv = await startManualClockEngine(t)
  await cancelDelayedBy(
    t,
    deniedEnv,
    generatePeerIdentity(),
    137,
    () => deniedEnv.gateway.send({ type: 'denied', reason: 'removed' }),
    'denied',
  )
  assert.equal(deniedEnv.engine.status().gatewayState, 'revoked')

  const pausedEnv = await startManualClockEngine(t)
  await cancelDelayedBy(
    t,
    pausedEnv,
    generatePeerIdentity(),
    137,
    () => pausedEnv.gateway.send({ type: 'paused', pauseReason: 'member' }),
    'paused',
  )
  assert.equal(pausedEnv.engine.status().gatewayState, 'paused')
})

test('forceRelay welcome and network-updated clear pending delayed punch-coordinate timers', async (t) => {
  const updatedEnv = await startManualClockEngine(t)
  await cancelDelayedBy(
    t,
    updatedEnv,
    generatePeerIdentity(),
    137,
    () => updatedEnv.gateway.send({ type: 'network-updated', networkId: NET_ID, forceRelay: true }),
    'network-updated forceRelay',
  )
  assert.equal(updatedEnv.engine.status().forceRelay, true)

  const welcomeEnv = await startManualClockEngine(t)
  await cancelDelayedBy(
    t,
    welcomeEnv,
    generatePeerIdentity(),
    137,
    () => welcomeEnv.gateway.send({ ...authorizedWelcome(), forceRelay: true }),
    'welcome forceRelay',
  )
  assert.equal(welcomeEnv.engine.status().forceRelay, true)
})

test('leaveNetwork (resetActiveSession) and stop clear pending delayed punch-coordinate timers', async (t) => {
  const leaveEnv = await startManualClockEngine(t)
  await cancelDelayedBy(
    t,
    leaveEnv,
    generatePeerIdentity(),
    137,
    () => leaveEnv.engine.leaveNetwork(),
    'leaveNetwork resetActiveSession',
  )
  assert.equal(leaveEnv.engine.status().gatewayState, 'unconfigured')

  const stopEnv = await startManualClockEngine(t)
  const stopPeer = generatePeerIdentity()
  const stopDue = await armDelayedCoordinate(stopEnv.gateway, stopEnv.clock, stopPeer, 137)
  stopEnv.engine.stop()
  assert.equal(stopEnv.clock.pendingTimes().includes(stopDue), false, 'stop() cleared pending delayed timer handle')
  stopEnv.clock.advance(200)
  assert.equal(stopEnv.logs.some((l) => l.includes(`beginPunch(${stopPeer.nodeId})`)), false, 'stop() did not run stale delayed coordinate')
  assert.equal(stopEnv.engine.status().peers.length, 0)
})

test('ws.close clears pending delayed punch-coordinate timers and the old connection epoch cannot replay them after reconnect', async (t) => {
  const env = await startManualClockEngine(t, { wsReconnectBaseMs: 40 })
  const peerOld = generatePeerIdentity()
  const due = await armDelayedCoordinate(env.gateway, env.clock, peerOld, 137)
  env.gateway.dropCurrentConnection()
  await waitFor(() => env.engine.status().gatewayState !== 'authorized', 'engine left authorized after ws close')
  await waitFor(() => !env.clock.pendingTimes().includes(due), 'ws.close cleared pending delayed timer handle')
  env.clock.advance(40)
  await waitFor(
    () => env.gateway.upgradeCount() >= 2 && env.engine.status().gatewayState === 'authorized',
    'engine reconnected and re-authorized',
  )
  env.logs.length = 0
  env.clock.advance(200)
  assert.equal(env.engine.status().peers.some((p) => p.nodeId === peerOld.nodeId), false, 'old connection generation delayed coordinate did not fire')
  assert.equal(env.logs.some((l) => l.includes(`beginPunch(${peerOld.nodeId})`)), false, 'old epoch guard blocks stale timer replay')

  const peerNew = generatePeerIdentity()
  await armDelayedCoordinate(env.gateway, env.clock, peerNew, 137)
  env.clock.advance(137)
  await waitFor(() => env.engine.status().peers.some((p) => p.nodeId === peerNew.nodeId), 'new connection generation delayed coordinate fires')
})

test('authorized welcome with empty peers clears pending delayed coordinates without ghost mount', async (t) => {
  const env = await startManualClockEngine(t)
  const peer = generatePeerIdentity()
  const due = await armDelayedCoordinate(env.gateway, env.clock, peer, 137)
  env.gateway.send(authorizedWelcome())
  await waitFor(() => !env.clock.pendingTimes().includes(due), 'authorized welcome cleared pending delayed timer handle')
  env.clock.advance(200)
  assert.equal(env.engine.status().peers.some((p) => p.nodeId === peer.nodeId), false, 'no ghost member from stale delayed coordinate')
  assert.equal(env.pool.mounted.includes(peer.nodeId), false, 'no ghost virtual mount from stale delayed coordinate')
})

test('an immediate announcePeer for the same node clears its pending delayed punch-coordinate timer', async (t) => {
  const env = await startManualClockEngine(t)
  const peer = generatePeerIdentity()
  const due = await armDelayedCoordinate(env.gateway, env.clock, peer, 137, {
    lanEndpoints: ['198.51.100.10:5000'],
  })
  env.logs.length = 0
  env.gateway.send({
    type: 'peer-joined',
    nodeId: peer.nodeId,
    publicKeyHex: peer.publicKeyHex,
    name: 'fresh-announce',
    lanEndpoints: ['198.51.100.99:6000'],
    reflexiveEndpoint: null,
    connSeq: 2,
  })
  await waitFor(
    () => env.engine.status().peers.some((p) => p.nodeId === peer.nodeId)
      && !env.clock.pendingTimes().includes(due),
    'immediate announcePeer replaced the pending delayed timer',
  )
  env.clock.advance(200)
  assert.equal(
    env.logs.filter((line) => line.includes(`beginPunch(${peer.nodeId})`)).length,
    1,
    'stale delayed coordinate did not re-announce after immediate peer-joined',
  )
  assert.equal(env.logs.some((line) => line.includes('re-anchored')), false, 'stale delayed coordinate did not overwrite the immediate announcement')
})

test('authorized welcome preserves an existing direct member offline grace instead of letting a stale delayed coordinate cancel it', async (t) => {
  const cleanup = createCleanupStack(t)
  const env = await startManualClockEngine(cleanup, { welcome: authorizedWelcome({ peerDirectMaxRttMs: 0 }) })
  const sockB = await openUdp()
  cleanup.add(async () => {
    const closed = new Promise((resolve) => sockB.once('close', resolve))
    try {
      sockB.close()
    } catch {
      return
    }
    await closed
  })
  const peerB = generatePeerIdentity()
  const mgrB = new PeerPunchManager({
    networkId: NET_ID,
    identity: peerB,
    socket: sockB,
    clock: manualClock(),
    punchIntervalMs: 100,
    punchRounds: 10,
    punchWindowMs: 1000,
  })
  t.after(() => mgrB.close())
  await mgrB.ready()

  env.gateway.send({
    type: 'peer-joined',
    nodeId: peerB.nodeId,
    publicKeyHex: peerB.publicKeyHex,
    name: 'direct-b',
    lanEndpoints: [endpointOf(sockB)],
    reflexiveEndpoint: null,
    connSeq: 1,
  })
  mgrB.beginPunch({
    peerNodeId: env.identity.nodeId,
    peerPublicKeyHex: env.identity.publicKeyHex,
    lanEndpoints: [endpointOf(env.sock)],
    reflexiveEndpoint: null,
  })
  await waitFor(() => {
    const member = env.engine.status().peers.find((p) => p.nodeId === peerB.nodeId)
    return member !== undefined && (member.path === 'lan' || member.path === 'p2p')
  }, 'direct member established')

  const staleDue = await armDelayedCoordinate(env.gateway, env.clock, peerB, 137, {
    lanEndpoints: [endpointOf(sockB)],
    reflexiveEndpoint: null,
  })
  env.logs.length = 0
  env.gateway.send(authorizedWelcome({ peers: [] }))
  await waitFor(() => !env.clock.pendingTimes().includes(staleDue), 'authorized welcome cleared stale delayed coordinate')
  const graceDue = env.clock.now() + 20_000
  await waitFor(() => env.clock.pendingTimes().includes(graceDue), 'offline gone grace timer armed')
  env.clock.advance(137)
  assert.equal(env.clock.pendingTimes().includes(graceDue), true, 'stale coordinate did not cancel offline grace timer')
  assert.equal(env.logs.some((l) => l.includes(`beginPunch(${peerB.nodeId})`)), false, 'stale coordinate did not re-announce the member')
  env.clock.advance(20_000 - 137)
  assert.equal(env.engine.status().peers.some((p) => p.nodeId === peerB.nodeId), false, 'member removed when offline grace expires')
})

test('repeated delayed punch-coordinate after the first window reset cannot push fallback past 1600ms', async (t) => {
  const cleanup = createCleanupStack(t)
  const lan = await openPacketSink(cleanup)
  const reflexive = await openPacketSink(cleanup)
  const env = await startManualClockEngine(cleanup)
  const peer = generatePeerIdentity()
  const fallbackCount = () => env.logs.filter((line) => line.includes('punch fallback')).length
  env.gateway.send({
    type: 'peer-joined',
    nodeId: peer.nodeId,
    publicKeyHex: peer.publicKeyHex,
    name: 'repeat-delayed',
    lanEndpoints: [lan.endpoint],
    reflexiveEndpoint: null,
    connSeq: 1,
  })
  await waitFor(() => env.logs.some((line) => line.includes(`beginPunch(${peer.nodeId})`)), 'initial punch started')
  env.clock.advance(600)
  assert.equal(fallbackCount(), 0)
  env.gateway.send({
    type: 'punch-coordinate',
    peerNodeId: peer.nodeId,
    publicKeyHex: peer.publicKeyHex,
    lanEndpoints: [lan.endpoint],
    reflexiveEndpoint: reflexive.endpoint,
    connSeq: 1,
  })
  await waitFor(
    () => env.logs.filter((line) => line.includes(`beginPunch(${peer.nodeId})`)).length >= 2,
    'first reflexive arrival reset the punch window',
  )
  env.clock.advance(950)
  assert.equal(env.clock.now(), 1550)
  assert.equal(fallbackCount(), 0)

  const sendDelayed = async (delayMs, previousDue) => {
    const due = env.clock.now() + delayMs
    env.gateway.send({
      type: 'punch-coordinate',
      peerNodeId: peer.nodeId,
      publicKeyHex: peer.publicKeyHex,
      lanEndpoints: [lan.endpoint],
      reflexiveEndpoint: reflexive.endpoint,
      connSeq: 1,
      startAfterMs: delayMs,
    })
    await waitFor(
      () => env.clock.pendingTimes().includes(due) && (previousDue === undefined || !env.clock.pendingTimes().includes(previousDue)),
      `delayed coordinate armed at ${due}`,
    )
    return due
  }

  const due1 = await sendDelayed(20)
  env.clock.advance(19)
  const due2 = await sendDelayed(20, due1)
  env.clock.advance(19)
  const due3 = await sendDelayed(20, due2)
  env.clock.advance(11)
  assert.equal(env.clock.now(), 1599)
  assert.equal(fallbackCount(), 0)
  await sendDelayed(20, due3)
  env.clock.advance(1)
  assert.equal(env.clock.now(), 1600)
  assert.equal(fallbackCount(), 1, 'repeated delayed coordinates cannot postpone the 1600ms fallback')
  assert.equal(env.clock.pendingTimes().includes(1600), false, 'no hidden extension timer remains at the original deadline')
})

test('welcome clearing a delayed punch-coordinate restores the original 1000ms fallback deadline', async (t) => {
  const cleanup = createCleanupStack(t)
  const lan = await openPacketSink(cleanup)
  const reflexive = await openPacketSink(cleanup)
  const env = await startManualClockEngine(cleanup)
  const peer = generatePeerIdentity()
  const fallbackCount = () => env.logs.filter((line) => line.includes('punch fallback')).length
  env.gateway.send({
    type: 'peer-joined',
    nodeId: peer.nodeId,
    publicKeyHex: peer.publicKeyHex,
    name: 'release-delayed',
    lanEndpoints: [lan.endpoint],
    reflexiveEndpoint: null,
    connSeq: 1,
  })
  await waitFor(() => env.logs.some((line) => line.includes(`beginPunch(${peer.nodeId})`)), 'initial punch started')
  env.clock.advance(990)
  const delayedDue = env.clock.now() + 2000
  env.gateway.send({
    type: 'punch-coordinate',
    peerNodeId: peer.nodeId,
    publicKeyHex: peer.publicKeyHex,
    lanEndpoints: [lan.endpoint],
    reflexiveEndpoint: reflexive.endpoint,
    connSeq: 1,
    startAfterMs: 2000,
  })
  await waitFor(() => env.clock.pendingTimes().includes(delayedDue), '2000ms delayed coordinate armed')
  env.clock.advance(5)
  assert.equal(env.clock.now(), 995)
  env.gateway.send(authorizedWelcome({
    peers: [{
      nodeId: peer.nodeId,
      publicKeyHex: peer.publicKeyHex,
      name: 'release-delayed',
      lanEndpoints: [lan.endpoint],
      reflexiveEndpoint: null,
      connSeq: 1,
    }],
  }))
  await waitFor(() => !env.clock.pendingTimes().includes(delayedDue), 'welcome cleared delayed coordinate timer handle')
  assert.equal(fallbackCount(), 0, 'fallback has not fired before the original base deadline')
  env.clock.advance(5)
  assert.equal(env.clock.now(), 1000)
  assert.equal(fallbackCount(), 1, 'fallback fires at the original 1000ms deadline after delayed coordinate cancellation')
})

test('replacing a pending delayed punch-coordinate during its hold preserves the window, key/nonce, and single reset', async (t) => {
  const cleanup = createCleanupStack(t)
  const lan = await openPacketSink(cleanup)
  const ref1 = await openPacketSink(cleanup)
  const ref2 = await openPacketSink(cleanup)
  const env = await startManualClockEngine(cleanup)
  const peer = generatePeerIdentity()
  const fallbackCount = () => env.logs.filter((line) => line.includes('punch fallback')).length
  env.gateway.send({
    type: 'peer-joined',
    nodeId: peer.nodeId,
    publicKeyHex: peer.publicKeyHex,
    name: 'replace-delayed',
    lanEndpoints: [lan.endpoint],
    reflexiveEndpoint: null,
    connSeq: 1,
  })
  await waitFor(() => env.logs.some((line) => line.includes(`beginPunch(${peer.nodeId})`)), 'initial punch started')
  await waitFor(() => lan.packets.length >= 1, 'initial LAN HELLO')
  const initial = lan.packets[0]
  assert.equal(initial.kind, 'zr-hello')

  env.clock.advance(990)
  const firstDue = 1010
  const firstHoldUntil = firstDue + DELAYED_COORDINATE_HOLD_GRACE_MS
  env.gateway.send({
    type: 'punch-coordinate',
    peerNodeId: peer.nodeId,
    publicKeyHex: peer.publicKeyHex,
    lanEndpoints: [lan.endpoint],
    reflexiveEndpoint: ref1.endpoint,
    connSeq: 1,
    startAfterMs: 20,
  })
  await waitFor(
    () => env.clock.pendingTimes().includes(firstDue) && env.clock.pendingTimes().includes(firstHoldUntil),
    'first delayed coordinate and hold expiry armed',
  )
  assert.equal(fallbackCount(), 0)

  env.clock.advance(5)
  assert.equal(env.clock.now(), 995)
  const replacementDue = env.clock.now() + 20
  const replacementHoldUntil = replacementDue + DELAYED_COORDINATE_HOLD_GRACE_MS
  env.gateway.send({
    type: 'punch-coordinate',
    peerNodeId: peer.nodeId,
    publicKeyHex: peer.publicKeyHex,
    lanEndpoints: [lan.endpoint],
    reflexiveEndpoint: ref2.endpoint,
    connSeq: 1,
    startAfterMs: 20,
  })
  await waitFor(
    () => !env.clock.pendingTimes().includes(firstDue)
      && env.clock.pendingTimes().includes(replacementDue)
      && env.clock.pendingTimes().includes(replacementHoldUntil)
      && !env.clock.pendingTimes().includes(firstHoldUntil),
    'replacement transferred the hold to the new delayed timer',
  )

  env.clock.advance(5)
  assert.equal(env.clock.now(), 1000)
  assert.equal(fallbackCount(), 0, 'replacement hold survives the original 1000ms deadline')
  assert.equal(ref1.packets.length, 0, 'superseded delayed coordinate never fired')
  assert.equal(ref2.packets.length, 0, 'replacement waits for its own startAfterMs')

  env.clock.advance(15)
  assert.equal(env.clock.now(), 1015)
  await waitFor(() => ref2.packets.length >= 1, 'replacement delayed coordinate fires')
  assert.equal(fallbackCount(), 0, 'no fallback while the delayed reset executes')
  const delayedHello = ref2.packets[0]
  assert.equal(delayedHello.kind, 'zr-hello')
  assert.equal(delayedHello.timestamp, 1015)
  assert.equal(delayedHello.nonce, initial.nonce, 'delayed reset preserves the session nonce')
  assert.equal(delayedHello.ephPubHex, initial.ephPubHex, 'delayed reset preserves the ephemeral key')
  assert.equal(env.clock.pendingTimes().includes(replacementHoldUntil), false, 'hold timer cleared by the reset window')

  // The single reset budget is consumed: a later delayed coordinate cannot hold
  // or extend the renewed window past its 2015ms deadline.
  env.clock.advance(975)
  assert.equal(env.clock.now(), 1990)
  const lateDue = env.clock.now() + 50
  env.gateway.send({
    type: 'punch-coordinate',
    peerNodeId: peer.nodeId,
    publicKeyHex: peer.publicKeyHex,
    lanEndpoints: [lan.endpoint],
    reflexiveEndpoint: ref2.endpoint,
    connSeq: 1,
    startAfterMs: 50,
  })
  await waitFor(() => env.clock.pendingTimes().includes(lateDue), 'post-reset delayed coordinate armed')
  assert.equal(env.clock.pendingTimes().includes(lateDue + DELAYED_COORDINATE_HOLD_GRACE_MS), false, 'no new hold after the single reset')
  env.clock.advance(25)
  assert.equal(env.clock.now(), 2015)
  assert.equal(fallbackCount(), 1, 'renewed window still falls back at its 2015ms deadline')
})

test('replacing an active hold with a shorter delay never shortens the original punch window', async (t) => {
  const cleanup = createCleanupStack(t)
  const lan = await openPacketSink(cleanup)
  const ref1 = await openPacketSink(cleanup)
  const ref2 = await openPacketSink(cleanup)
  const env = await startManualClockEngine(cleanup)
  const peer = generatePeerIdentity()
  const fallbackCount = () => env.logs.filter((line) => line.includes('punch fallback')).length
  env.gateway.send({
    type: 'peer-joined',
    nodeId: peer.nodeId,
    publicKeyHex: peer.publicKeyHex,
    name: 'shorter-replace-hold',
    lanEndpoints: [lan.endpoint],
    reflexiveEndpoint: null,
    connSeq: 1,
  })
  await waitFor(() => env.logs.some((line) => line.includes(`beginPunch(${peer.nodeId})`)), 'initial punch started')
  await waitFor(() => lan.packets.length >= 1, 'initial LAN HELLO')
  const initial = lan.packets[0]
  assert.equal(initial.kind, 'zr-hello')

  // Acquire a 200ms hold at t=900 (deadline=1000, holdUntil=1100+grace).
  env.clock.advance(900)
  const initialHoldUntil = 1100 + DELAYED_COORDINATE_HOLD_GRACE_MS
  env.gateway.send({
    type: 'punch-coordinate',
    peerNodeId: peer.nodeId,
    publicKeyHex: peer.publicKeyHex,
    lanEndpoints: [lan.endpoint],
    reflexiveEndpoint: ref1.endpoint,
    connSeq: 1,
    startAfterMs: 200,
  })
  await waitFor(() => env.clock.pendingTimes().includes(initialHoldUntil), `200ms hold armed at t=${initialHoldUntil}`)

  // Replace with a 20ms delay at t=910 (callback at t=930, holdUntil=930+grace < 1000).
  // The transferred hold expiry must floor at the original 1000ms deadline, not 930+grace.
  env.clock.advance(10)
  assert.equal(env.clock.now(), 910)
  const shorterHoldUntil = 930 + DELAYED_COORDINATE_HOLD_GRACE_MS
  env.gateway.send({
    type: 'punch-coordinate',
    peerNodeId: peer.nodeId,
    publicKeyHex: peer.publicKeyHex,
    lanEndpoints: [lan.endpoint],
    reflexiveEndpoint: ref2.endpoint,
    connSeq: 1,
    startAfterMs: 20,
  })
  await waitFor(
    () => env.clock.pendingTimes().includes(930)
      && env.clock.pendingTimes().includes(1000)
      && !env.clock.pendingTimes().includes(shorterHoldUntil),
    'shorter replacement floors expiry at original 1000ms deadline',
  )

  env.clock.advance(20)
  assert.equal(env.clock.now(), 930)
  await waitFor(() => ref2.packets.length >= 1, 'shorter replacement sends reflexive HELLO')
  assert.equal(fallbackCount(), 0, 'no premature fallback at 930/931ms')
  assert.equal(ref2.packets[0].nonce, initial.nonce)
  assert.equal(ref2.packets[0].ephPubHex, initial.ephPubHex)
})

test('an overdue unheld punch window at deadline+1ms refuses hold and reset without extending its key/nonce', async (t) => {
  const cleanup = createCleanupStack(t)
  for (const scenario of [
    { label: 'delayed hold attempt', startAfterMs: 20 },
    { label: 'immediate reset attempt', startAfterMs: 0 },
  ]) {
    const lan = await openPacketSink(cleanup)
    const reflexive = await openPacketSink(cleanup)
    const env = await startManualClockEngine(cleanup)
    const peer = generatePeerIdentity()
    const fallbackCount = () => env.logs.filter((line) => line.includes('punch fallback')).length
    env.gateway.send({
      type: 'peer-joined',
      nodeId: peer.nodeId,
      publicKeyHex: peer.publicKeyHex,
      name: `overdue-${scenario.startAfterMs}`,
      lanEndpoints: [lan.endpoint],
      reflexiveEndpoint: null,
      connSeq: 1,
    })
    await waitFor(() => env.logs.some((line) => line.includes(`beginPunch(${peer.nodeId})`)), `${scenario.label}: initial punch started`)
    await waitFor(() => lan.packets.length >= 1, `${scenario.label}: initial LAN HELLO`)
    const initial = lan.packets[0]
    assert.equal(initial.kind, 'zr-hello')

    env.clock.setNow(1001)
    assert.equal(env.clock.pendingTimes().includes(1000), true, 'overdue 1000ms timer has not fired yet')
    const beforePackets = lan.packets.length
    env.gateway.send({
      type: 'punch-coordinate',
      peerNodeId: peer.nodeId,
      publicKeyHex: peer.publicKeyHex,
      lanEndpoints: [lan.endpoint],
      reflexiveEndpoint: reflexive.endpoint,
      connSeq: 1,
      ...(scenario.startAfterMs > 0 ? { startAfterMs: scenario.startAfterMs } : {}),
    })
    await waitFor(() => fallbackCount() === 1, `${scenario.label}: overdue window falls back`)
    assert.equal(lan.packets.length, beforePackets, `${scenario.label}: expired window sends no HELLO`)
    assert.equal(reflexive.packets.length, 0, `${scenario.label}: expired window sends no reflexive HELLO`)
    assert.equal(env.clock.pendingTimes().includes(1021 + DELAYED_COORDINATE_HOLD_GRACE_MS), false, `${scenario.label}: no hold expiry armed past the deadline`)

    env.clock.advance(25)
    assert.equal(fallbackCount(), 1, `${scenario.label}: fallback fires once`)
    if (scenario.startAfterMs > 0) {
      await waitFor(() => lan.packets.length >= beforePackets + 1, `${scenario.label}: later delayed coordinate starts a fresh handshake`)
      const fresh = lan.packets[beforePackets]
      assert.notEqual(fresh.nonce, initial.nonce, `${scenario.label}: expired nonce is not reused`)
      assert.notEqual(fresh.ephPubHex, initial.ephPubHex, `${scenario.label}: expired ephemeral key is not reused`)
    } else {
      assert.equal(lan.packets.length, beforePackets, `${scenario.label}: expired window stays idle`)
    }
  }
})

test('cancelling a replaced delayed coordinate releases the transferred hold and falls back at the original deadline', async (t) => {
  const cleanup = createCleanupStack(t)
  for (const scenario of [
    {
      label: 'welcome',
      cancel: (env, peer, lan) => env.gateway.send(authorizedWelcome({
        peers: [{
          nodeId: peer.nodeId,
          publicKeyHex: peer.publicKeyHex,
          name: 'cancel-replaced',
          lanEndpoints: [lan.endpoint],
          reflexiveEndpoint: null,
          connSeq: 1,
        }],
      })),
    },
    {
      label: 'coordinate without hold',
      cancel: (env, peer, lan) => env.gateway.send({
        type: 'punch-coordinate',
        peerNodeId: peer.nodeId,
        publicKeyHex: peer.publicKeyHex,
        lanEndpoints: [lan.endpoint],
        reflexiveEndpoint: null,
        connSeq: 1,
      }),
    },
  ]) {
    const lan = await openPacketSink(cleanup)
    const ref1 = await openPacketSink(cleanup)
    const ref2 = await openPacketSink(cleanup)
    const env = await startManualClockEngine(cleanup)
    const peer = generatePeerIdentity()
    const fallbackCount = () => env.logs.filter((line) => line.includes('punch fallback')).length
    env.gateway.send({
      type: 'peer-joined',
      nodeId: peer.nodeId,
      publicKeyHex: peer.publicKeyHex,
      name: 'cancel-replaced',
      lanEndpoints: [lan.endpoint],
      reflexiveEndpoint: null,
      connSeq: 1,
    })
    await waitFor(() => env.logs.some((line) => line.includes(`beginPunch(${peer.nodeId})`)), `${scenario.label}: initial punch started`)
    env.clock.advance(990)
    const firstDue = 1010
    const firstHoldUntil = firstDue + DELAYED_COORDINATE_HOLD_GRACE_MS
    env.gateway.send({
      type: 'punch-coordinate',
      peerNodeId: peer.nodeId,
      publicKeyHex: peer.publicKeyHex,
      lanEndpoints: [lan.endpoint],
      reflexiveEndpoint: ref1.endpoint,
      connSeq: 1,
      startAfterMs: 20,
    })
    await waitFor(
      () => env.clock.pendingTimes().includes(firstDue) && env.clock.pendingTimes().includes(firstHoldUntil),
      `${scenario.label}: initial hold armed`,
    )
    env.clock.advance(5)
    const replacementDue = env.clock.now() + 20
    const replacementHoldUntil = replacementDue + DELAYED_COORDINATE_HOLD_GRACE_MS
    env.gateway.send({
      type: 'punch-coordinate',
      peerNodeId: peer.nodeId,
      publicKeyHex: peer.publicKeyHex,
      lanEndpoints: [lan.endpoint],
      reflexiveEndpoint: ref2.endpoint,
      connSeq: 1,
      startAfterMs: 20,
    })
    await waitFor(
      () => !env.clock.pendingTimes().includes(firstDue)
        && env.clock.pendingTimes().includes(replacementDue)
        && env.clock.pendingTimes().includes(replacementHoldUntil),
      `${scenario.label}: replacement hold armed`,
    )
    scenario.cancel(env, peer, lan)
    await waitFor(
      () => !env.clock.pendingTimes().includes(replacementDue) && !env.clock.pendingTimes().includes(replacementHoldUntil),
      `${scenario.label}: cancelled timer and hold released`,
    )
    assert.equal(fallbackCount(), 0, `${scenario.label}: no premature fallback before the base deadline`)
    env.clock.advance(5)
    assert.equal(env.clock.now(), 1000)
    assert.equal(fallbackCount(), 1, `${scenario.label}: fallback fires at the original 1000ms deadline`)
    assert.equal(ref1.packets.length + ref2.packets.length, 0, `${scenario.label}: no reflexive HELLO after cancellation`)
  }
})

test('delayed punch-coordinate absorbs 20ms timer jitter and preserves reflexive endpoint for silent reprobe after extreme lag', async (t) => {
  const cleanup = createCleanupStack(t)
  // Part 1: 20ms timer jitter still lands inside the hold grace window and reuses the session.
  const lan = await openPacketSink(cleanup)
  const reflexive = await openPacketSink(cleanup)
  const env = await startManualClockEngine(cleanup)
  const peer = generatePeerIdentity()
  const fallbackCount = () => env.logs.filter((line) => line.includes('punch fallback')).length
  env.gateway.send({
    type: 'peer-joined',
    nodeId: peer.nodeId,
    publicKeyHex: peer.publicKeyHex,
    name: 'jitter-delayed',
    lanEndpoints: [lan.endpoint],
    reflexiveEndpoint: null,
    connSeq: 1,
  })
  await waitFor(() => env.logs.some((line) => line.includes(`beginPunch(${peer.nodeId})`)), 'initial punch started')
  await waitFor(() => lan.packets.length >= 1, 'initial LAN HELLO')
  const initial = lan.packets[0]
  assert.equal(initial.kind, 'zr-hello')

  env.clock.advance(990)
  const due = 1010
  const holdUntil = due + DELAYED_COORDINATE_HOLD_GRACE_MS
  env.gateway.send({
    type: 'punch-coordinate',
    peerNodeId: peer.nodeId,
    publicKeyHex: peer.publicKeyHex,
    lanEndpoints: [lan.endpoint],
    reflexiveEndpoint: reflexive.endpoint,
    connSeq: 1,
    startAfterMs: 20,
  })
  await waitFor(
    () => env.clock.pendingTimes().includes(due) && env.clock.pendingTimes().includes(holdUntil),
    'delayed coordinate and jitter-graced hold armed',
  )

  // Simulate 20ms event-loop / Windows timer jitter past due=1010.
  env.clock.setNow(due + 20)
  env.clock.advance(0)
  await waitFor(() => reflexive.packets.length >= 1, 'jittered delayed coordinate fires reflexive HELLO')
  assert.equal(fallbackCount(), 0, 'no fallback when callback fires 20ms late within hold grace')
  assert.equal(reflexive.packets[0].timestamp, due + 20)
  assert.equal(reflexive.packets[0].nonce, initial.nonce, 'jittered reset preserves the session nonce')
  assert.equal(reflexive.packets[0].ephPubHex, initial.ephPubHex, 'jittered reset preserves the ephemeral key')
  assert.equal(env.clock.pendingTimes().includes(holdUntil), false, 'hold timer cleared by the reset window')

  // Part 2: extreme lag past holdUntil triggers fallback with no immediate HELLO,
  // then silent reprobe probes the new reflexive endpoint with a fresh handshake.
  const lan2 = await openPacketSink(cleanup)
  const reflexive2 = await openPacketSink(cleanup)
  const env2 = await startManualClockEngine(cleanup)
  const peer2 = generatePeerIdentity()
  const fallbackCount2 = () => env2.logs.filter((line) => line.includes('punch fallback')).length
  env2.gateway.send({
    type: 'peer-joined',
    nodeId: peer2.nodeId,
    publicKeyHex: peer2.publicKeyHex,
    name: 'extreme-lag-delayed',
    lanEndpoints: [lan2.endpoint],
    reflexiveEndpoint: null,
    connSeq: 1,
  })
  await waitFor(() => env2.logs.some((line) => line.includes(`beginPunch(${peer2.nodeId})`)), 'extreme lag: initial punch started')
  await waitFor(() => lan2.packets.length >= 1, 'extreme lag: initial LAN HELLO')
  const initial2 = lan2.packets[0]
  assert.equal(initial2.kind, 'zr-hello')

  env2.clock.advance(990)
  const due2 = 1010
  const holdUntil2 = due2 + DELAYED_COORDINATE_HOLD_GRACE_MS
  env2.gateway.send({
    type: 'punch-coordinate',
    peerNodeId: peer2.nodeId,
    publicKeyHex: peer2.publicKeyHex,
    lanEndpoints: [lan2.endpoint],
    reflexiveEndpoint: reflexive2.endpoint,
    connSeq: 1,
    startAfterMs: 20,
  })
  await waitFor(
    () => env2.clock.pendingTimes().includes(due2) && env2.clock.pendingTimes().includes(holdUntil2),
    'extreme lag: delayed coordinate and hold armed',
  )

  const beforeLanCount2 = lan2.packets.length
  env2.clock.setNow(holdUntil2 + 10)
  env2.clock.advance(0)
  await waitFor(() => fallbackCount2() === 1, 'extreme lag past hold triggers fallback once')
  assert.equal(lan2.packets.length, beforeLanCount2, 'extreme lag expired window sends no immediate LAN HELLO')
  assert.equal(reflexive2.packets.length, 0, 'extreme lag expired window sends no immediate reflexive HELLO')

  // First silent reprobe fires after 3000ms (engine default) and must probe the preserved reflexive endpoint.
  env2.clock.advance(3000)
  await waitFor(() => reflexive2.packets.length >= 1, 'silent reprobe probes preserved reflexive endpoint')
  assert.notEqual(reflexive2.packets[0].nonce, initial2.nonce, 'silent reprobe uses a fresh nonce')
  assert.notEqual(reflexive2.packets[0].ephPubHex, initial2.ephPubHex, 'silent reprobe uses a fresh ephemeral key')
  assert.equal(fallbackCount2(), 1, 'fallback fires only once before silent reprobe')
})

test('MF-1: 13 rapid forceRelay toggles keep STUN probe listeners bounded, emit no MaxListenersExceededWarning, and send no STUN after forceRelay=true', async (t) => {
  const cleanup = createCleanupStack(t)
  const gateway = await startFakeWsGateway()
  const listener = await startProbeListener()
  cleanup.add(async () => { await listener.close(); await gateway.close() })
  const clock = manualClock()
  const sockets = []
  const origCreateSocket = dgram.createSocket.bind(dgram)
  t.mock.method(dgram, 'createSocket', (opts) => {
    const sock = origCreateSocket(opts)
    sockets.push(sock)
    return sock
  })
  const warnings = []
  const onWarning = (warning) => warnings.push(warning)
  process.on('warning', onWarning)
  cleanup.add(() => process.removeListener('warning', onWarning))

  gateway.welcome = authorizedWelcome({ stun: { primaryPort: listener.port, altPort: null } })
  const node = await startBareNode(cleanup, gateway, {
    clock,
    stunProbeTimeoutMs: 60_000,
    punch: { enableIpv6: false },
  })
  await waitFor(() => node.engine.status().gatewayState === 'authorized', 'authorized')
  await waitFor(() => listener.packets.length >= 1, 'initial STUN probe in flight')
  assert.equal(sockets.length, 1, 'punch manager owns the one shared UDP socket')
  const probeSocket = sockets[0]
  const baseMessage = probeSocket.listenerCount('message')
  const baseError = probeSocket.listenerCount('error')
  const baseClose = probeSocket.listenerCount('close')
  assert.ok(baseMessage >= 2, 'punch + in-flight probe listeners present')

  let forceRelay = false
  for (let i = 0; i < 13; i++) {
    forceRelay = !forceRelay
    gateway.send({ type: 'network-updated', networkId: node.networkId, forceRelay })
    await waitFor(() => node.engine.status().forceRelay === forceRelay, `forceRelay=${forceRelay} applied (#${i + 1})`)
    assert.ok(probeSocket.listenerCount('message') <= baseMessage, `message listeners bounded after toggle #${i + 1}`)
    assert.ok(probeSocket.listenerCount('error') <= baseError, `error listeners bounded after toggle #${i + 1}`)
    assert.ok(probeSocket.listenerCount('close') <= baseClose, `close listeners bounded after toggle #${i + 1}`)
  }
  assert.equal(forceRelay, true, 'toggle loop ends under forceRelay=true')
  assert.equal(probeSocket.listenerCount('message'), baseMessage - 1, 'forceRelay=true cancelled the in-flight probe')
  const packetsUnderForceRelay = listener.packets.length
  await sleep(450)
  assert.equal(listener.packets.length, packetsUnderForceRelay, 'no STUN packets after forceRelay=true')
  assert.deepEqual(warnings.filter((w) => w?.name === 'MaxListenersExceededWarning'), [], 'no MaxListenersExceededWarning')
})

test('MF-2: WS reconnect welcome after a LAN IP change never punches removed peer A or stale peer B endpoints', async (t) => {
  const cleanup = createCleanupStack(t)
  const gateway = await startFakeWsGateway()
  const clock = manualClock()
  const sockA = await openUdp()
  const sockBOld = await openUdp()
  const sockBNew = await openUdp()
  cleanup.add(async () => {
    const closes = [sockA, sockBOld, sockBNew].map((sock) => waitClose(sock))
    for (const sock of [sockA, sockBOld, sockBNew]) sock.close()
    await Promise.all(closes)
    await gateway.close()
  })
  const hellosA = []
  const hellosBOld = []
  const hellosBNew = []
  sockA.on('message', (buf) => hellosA.push(buf))
  sockBOld.on('message', (buf) => hellosBOld.push(buf))
  sockBNew.on('message', (buf) => hellosBNew.push(buf))

  const peerA = generatePeerIdentity()
  const peerB = generatePeerIdentity()
  let currentLanIp = '192.0.2.10'
  const readNets = () => ({
    lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }],
    en0: [{ address: currentLanIp, netmask: '255.255.255.0', family: 'IPv4', mac: '00:11:22:33:44:55', internal: false, cidr: `${currentLanIp}/24` }],
  })
  const welcomeWith = (peers) => authorizedWelcome({ peers })
  gateway.welcome = welcomeWith([
    { nodeId: peerA.nodeId, publicKeyHex: peerA.publicKeyHex, name: 'peer-a', lanEndpoints: [endpointOf(sockA)], reflexiveEndpoint: null, connSeq: 1 },
    { nodeId: peerB.nodeId, publicKeyHex: peerB.publicKeyHex, name: 'peer-b', lanEndpoints: [endpointOf(sockBOld)], reflexiveEndpoint: null, connSeq: 1 },
  ])
  const node = await startBareNode(cleanup, gateway, {
    clock,
    networkInterfaces: readNets,
    relayPool: fakePool(),
    punch: { punchRounds: 1, punchWindowMs: 400, reprobeInitialDelaysMs: [60_000, 120_000], reprobeIntervalMs: 60_000, enableIpv6: false },
  })
  await waitFor(() => node.engine.status().gatewayState === 'authorized', 'authorized')
  await waitFor(() => hellosA.length >= 1, 'initial HELLO to peer A')
  await waitFor(() => hellosBOld.length >= 1, 'initial HELLO to peer B old endpoint')
  // Let the punch windows expire so a stale re-punch would start fresh rounds.
  clock.advance(500)
  assert.equal(node.engine.status().peers.every((peer) => peer.path === 'relay'), true, 'both peers fell back to relay')
  await sleep(30)
  const hellosABaseline = hellosA.length
  const hellosBOldBaseline = hellosBOld.length

  // The local LAN IP changes while the WS is down; the next welcome drops peer A
  // and moves peer B to its new endpoint.
  currentLanIp = '192.0.2.20'
  gateway.welcome = welcomeWith([
    { nodeId: peerB.nodeId, publicKeyHex: peerB.publicKeyHex, name: 'peer-b', lanEndpoints: [endpointOf(sockBNew)], reflexiveEndpoint: null, connSeq: 1 },
  ])
  gateway.dropCurrentConnection()
  await waitFor(() => node.engine.status().gatewayState !== 'authorized', 'ws closed')
  clock.advance(40)
  await waitFor(
    () => gateway.upgradeCount() === 2 && node.engine.status().gatewayState === 'authorized',
    'reconnected with the new welcome',
  )
  await waitFor(
    () => node.engine.status().peers.length === 1 && node.engine.status().peers[0].nodeId === peerB.nodeId,
    'membership reconciled to peer B only',
  )
  await waitFor(() => hellosBNew.length >= 1, 'HELLO to peer B new endpoint')
  await sleep(30)
  assert.equal(hellosA.length, hellosABaseline, 'removed peer A receives no HELLO after reconnect')
  assert.equal(hellosBOld.length, hellosBOldBaseline, 'stale peer B endpoint receives no HELLO after reconnect')
})

test('MF-3: local interface change immediately probes an established direct peer with an encrypted PING before any keepalive tick', async (t) => {
  let currentLanIp = '192.0.2.10'
  const readNets = () => ({
    lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }],
    en0: [{ address: currentLanIp, netmask: '255.255.255.0', family: 'IPv4', mac: '00:11:22:33:44:55', internal: false, cidr: `${currentLanIp}/24` }],
  })
  const env = await buildRttPair(t, {
    cap: 300,
    welcomeExtra: { continuityId: CONTINUITY_ID },
    engineOptions: { networkInterfaces: readNets },
  })
  await env.waitReady()
  await env.sample(40)
  await env.sample(40)
  assert.equal(env.peerOf().path, 'lan', 'peer is direct LAN')
  const pingsBefore = env.sniffA.pings.length
  const lastPingAtBefore = env.sniffA.lastPingAt

  currentLanIp = '192.0.2.20'
  // addressWatch polls every 500ms and calls syncSelfLanKey(nets)
  env.clock.advance(500)
  assert.equal(env.sniffA.pings.length, pingsBefore + 1, 'interface change emits one immediate PING')
  const probePing = env.sniffA.pings.at(-1)
  assert.ok(env.clock.now() - lastPingAtBefore < KEEPALIVE_MS, 'no keepalive interval elapsed')
  assert.ok(probePing.at > lastPingAtBefore && probePing.at - lastPingAtBefore < KEEPALIVE_MS, 'PING left on the addressWatch tick, not a keepalive tick')
  assert.equal(probePing.port, env.socketB.address().port, 'PING targets the established peer endpoint')
  assert.equal(probePing.host, '127.0.0.1')
})

test('MF-4: one continuous outage with relayHoldBaseMs=10s charges a single hold step when onDirectLost lands after the hold expires', async (t) => {
  const env = await buildRttPair(t, {
    cap: 300,
    engineOptions: {
      punch: {
        keepAliveMs: KEEPALIVE_MS,
        keepAliveLostFrames: 7, // loss deadline lands 24.5s after lastSeen, past the 10s hold
        reprobeInitialDelaysMs: [500, 1_000],
        reprobeIntervalMs: 800,
        fastConfirmDelayMs: 0,
      },
    },
  })
  await env.waitReady()
  env.gateway.send({ type: 'network-updated', networkId: NET_ID, peerTuning: { relayHoldBaseMs: 10_000 } })
  await waitFor(() => env.engine.status().peerTuning.relayHoldBaseMs === 10_000, 'relayHoldBaseMs=10s applied')
  await env.sample(40)
  await env.sample(40)
  assert.equal(env.peerOf().path, 'lan')

  // Continuous outage: keepalive demotion arms the 10s hold, which expires
  // while the link is still silent; onDirectLost then lands later in the same outage.
  env.gateB.dropAll = true
  env.clock.advanceUntil(() => env.logs.some((line) => line.includes('keepalive unanswered')), 30_000)
  assert.ok(env.logs.some((line) => line.includes('keepalive unanswered')), 'keepalive demotion armed the hold')
  const demotedAt = env.clock.now()
  assert.equal(env.peerOf().path, 'relay')
  env.clock.advanceUntil(() => env.logs.some((line) => line.includes('direct lost')), 30_000)
  assert.ok(env.logs.some((line) => line.includes('direct lost')), 'onDirectLost landed during the same outage')
  const lostAt = env.clock.now()
  assert.ok(lostAt > demotedAt + 10_000, 'onDirectLost landed after the 10s hold expired')

  // Restore UDP: with no second hold armed, the peer promotes before
  // lostAt + 20s, which is when a stacked 20s hold would have expired.
  await sleep(10) // let the last pre-loss PING land while B's replies are still dropped
  env.gateB.dropAll = false
  env.gateB.dropFirstPing = true
  env.logs.length = 0
  env.clock.advance(1_000)
  await env.waitReady()
  await env.sample(40)
  await env.sample(40)
  assert.equal(env.peerOf().path, 'lan', 'promotes without waiting for a stacked 20s hold')
  assert.ok(env.clock.now() < lostAt + 20_000, `promoted ${env.clock.now() - lostAt}ms after onDirectLost, before a second 20s hold expires`)

  // A second outage proves relayHoldStep stayed at 1: its hold lasts 20s, not 40s.
  env.logs.length = 0
  env.gateB.dropAll = true
  env.clock.advanceUntil(() => env.logs.some((line) => line.includes('keepalive unanswered')), 20_000)
  const demotedAgainAt = env.clock.now()
  assert.equal(env.peerOf().path, 'relay')
  await sleep(10) // let the demoting PING land while B's replies are still dropped
  env.gateB.dropAll = false
  while (env.clock.now() < demotedAgainAt + 19_000) {
    await env.sample(40)
    assert.equal(env.peerOf().path, 'relay', 'stays relay inside the 20s hold')
  }
  while (env.clock.now() < demotedAgainAt + 30_000 && env.peerOf().path !== 'lan') {
    await env.sample(40)
  }
  assert.equal(env.peerOf().path, 'lan', 'second outage promotes after a 20s hold (step stayed 1, not 2)')
})

test('MF-5: same-connection forceRelay welcome cancels an in-flight idle STUN refresh and ignores its late reply', async (t) => {
  const cleanup = createCleanupStack(t)
  const gateway = await startFakeWsGateway()
  const primary = await startProbeListener()
  const alt = await startProbeListener()
  cleanup.add(async () => { await alt.close(); await primary.close(); await gateway.close() })
  const clock = manualClock()
  const sockets = []
  const origCreateSocket = dgram.createSocket.bind(dgram)
  t.mock.method(dgram, 'createSocket', (opts) => {
    const sock = origCreateSocket(opts)
    sockets.push(sock)
    return sock
  })
  const stun = { primaryPort: primary.port, altPort: alt.port }
  gateway.welcome = authorizedWelcome({ stun })
  const node = await startBareNode(cleanup, gateway, {
    clock,
    pathReportMs: 15_000,
    stunKeepFreshMs: 15_000,
    punch: { enableIpv6: false },
  })
  await waitFor(() => node.engine.status().gatewayState === 'authorized', 'authorized')
  await waitFor(() => primary.packets.length >= 1 && alt.packets.length >= 1, 'initial STUN probe')
  primary.replyNonce(primary.packets[0].parsed.nonce)
  alt.replyNonce(alt.packets[0].parsed.nonce)
  await waitFor(() => node.logs.filter((line) => line.includes('STUN probe →')).length >= 1, 'initial STUN settled')
  gateway.send({ type: 'nat-updated', natType: 'cone', reflexiveEndpoint: '203.0.113.10:40000' })
  await waitFor(() => node.engine.status().natType === 'cone', 'natType cone')

  // The idle keep-fresh refresh fires from the 15s pathReport tick and stays unanswered.
  clock.advance(15_000)
  await waitFor(() => primary.packets.length === 2 && alt.packets.length === 2, 'idle STUN refresh in flight')
  assert.equal(sockets.length, 1, 'STUN reuses the punch manager socket')
  const probeSocket = sockets[0]
  const baseListeners = probeSocket.listenerCount('message')
  assert.ok(baseListeners >= 2, 'in-flight probe attached its socket listener')
  const settledLogsBefore = node.logs.filter((line) => line.includes('STUN probe →')).length

  // Same-connection welcome flips forceRelay: the in-flight probe is aborted.
  gateway.welcome = authorizedWelcome({ stun, forceRelay: true })
  gateway.resendWelcome()
  await waitFor(() => node.engine.status().forceRelay === true, 'forceRelay enabled via welcome')
  await waitFor(() => probeSocket.listenerCount('message') === baseListeners - 1, 'welcome detaches the in-flight probe listener')

  // Late replies for the cancelled probe must neither mutate natType nor log a result.
  primary.replyNonce(primary.packets[1].parsed.nonce)
  alt.replyNonce(alt.packets[1].parsed.nonce)
  await sleep(60)
  assert.equal(node.engine.status().natType, 'cone', 'late STUN reply does not mutate natType')
  assert.equal(
    node.logs.filter((line) => line.includes('STUN probe →')).length,
    settledLogsBefore,
    'cancelled probe logs no result',
  )
})

const { SimulatedNat } = require('./helpers/simulated-nat.cjs')

test('stage diagnostics: stun_probe_failed, punch_zero_candidates, punch_symmetric_mismatch, peer natType, and punchCounters', async (t) => {
  const cleanup = createCleanupStack(t)
  const gateway = await startFakeWsGateway({ challenge: true })
  const peerZero = generatePeerIdentity()
  const peerSym = generatePeerIdentity()
  const telemetry = []

  // Local UDP STUN servers: initially silent (triggers stun_probe_failed), then return differing ports (symmetric)
  let stunRespond = false
  const stunPrimary = dgram.createSocket('udp4')
  const stunAlt = dgram.createSocket('udp4')
  await Promise.all([
    new Promise((r) => stunPrimary.bind(0, '127.0.0.1', r)),
    new Promise((r) => stunAlt.bind(0, '127.0.0.1', r)),
  ])
  cleanup.add(() => { try { stunPrimary.close() } catch {} })
  cleanup.add(() => { try { stunAlt.close() } catch {} })

  const replyStun = (sock, portOffset) => (msg, rinfo) => {
    if (!stunRespond) return
    let parsed
    try { parsed = JSON.parse(msg.toString('utf8')) } catch { return }
    if (parsed.type !== 'stun-probe') return
    const reply = Buffer.from(JSON.stringify({
      type: 'stun-reply',
      nonce: parsed.nonce,
      reflexiveIp: '203.0.113.9',
      reflexivePort: portOffset === 0
        ? rinfo.port
        : (rinfo.port <= 65435 ? rinfo.port + portOffset : rinfo.port - portOffset),
      natType: 'unknown',
    }))
    sock.send(reply, rinfo.port, rinfo.address)
  }
  stunPrimary.on('message', replyStun(stunPrimary, 0))
  stunAlt.on('message', replyStun(stunAlt, 100))

  const zeroPeerEntry = {
    nodeId: peerZero.nodeId,
    publicKeyHex: peerZero.publicKeyHex,
    name: 'zero-cand-peer',
    lanEndpoints: [],
    reflexiveEndpoint: null,
    natType: 'unknown',
    connSeq: 1,
  }
  gateway.welcome = authorizedWelcome({
    peers: [
      zeroPeerEntry,
      {
        nodeId: peerSym.nodeId,
        publicKeyHex: peerSym.publicKeyHex,
        name: 'sym-peer',
        lanEndpoints: [],
        reflexiveEndpoint: '198.51.100.44:55555',
        natType: 'symmetric',
        connSeq: 1,
      },
    ],
  })

  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'zr-diag-')), 'state.json')
  cleanup.rmTempDir(path.dirname(stateFile))
  const identity = ensurePeerIdentity(stateFile)
  const pool = fakePool()
  const engine = createPeerEngine({
    stateFile,
    identity,
    relayPool: pool,
    relayHandler: () => undefined,
    relaySecret: () => 'secret',
    serverName: () => 'diag-node',
    networkInterfaces: () => ({}),
    onTelemetryError: (ev) => telemetry.push(ev.errorCode),
    stunProbeTimeoutMs: 400,
    udpProbe: { primaryPort: stunPrimary.address().port, altPort: stunAlt.address().port },
  })
  cleanup.add(() => engine.stop())
  cleanup.add(() => gateway.close())

  const joined = await engine.joinNetwork(`zr-net+insecure://127.0.0.1:${gateway.port}/${NET_ID}#join-key`)
  assert.equal(joined.ok, true)
  await waitFor(() => engine.status().gatewayState === 'authorized', 'authorized')
  await waitFor(() => telemetry.includes('stun_probe_failed'), 'stun_probe_failed emitted', 4000)
  await waitFor(() => telemetry.includes('punch_zero_candidates'), 'punch_zero_candidates emitted', 4000)

  const st1 = engine.status()
  assert.equal(st1.stunProbeStatus, 'timeout')
  assert.equal(typeof st1.stunProbeLatencyMs, 'number')
  assert.ok(st1.punchCounters.stunFailures >= 1)
  assert.ok(st1.punchCounters.zeroCandidatePunches >= 1)
  const pZero = st1.peers.find((p) => p.nodeId === peerZero.nodeId)
  const pSym = st1.peers.find((p) => p.nodeId === peerSym.nodeId)
  assert.equal(pZero?.natType, 'unknown')
  assert.equal(pSym?.natType, 'symmetric')

  // Enable STUN replies with differing ports -> a fresh engine classifies local natType as 'symmetric'.
  // The second engine's welcome carries only the zero-candidate peer, so the
  // symmetric peer below exists solely because punch-coordinate created it.
  stunRespond = true
  engine.stop()
  gateway.welcome = authorizedWelcome({ peers: [zeroPeerEntry] })
  const stateFile2 = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'zr-diag2-')), 'state.json')
  cleanup.rmTempDir(path.dirname(stateFile2))
  const identity2 = ensurePeerIdentity(stateFile2)
  const telemetry2 = []
  const engine2 = createPeerEngine({
    stateFile: stateFile2,
    identity: identity2,
    relayPool: fakePool(),
    relayHandler: () => undefined,
    relaySecret: () => 'secret',
    serverName: () => 'diag-node-2',
    networkInterfaces: () => ({}),
    onTelemetryError: (ev) => telemetry2.push(ev.errorCode),
    stunProbeTimeoutMs: 400,
    udpProbe: { primaryPort: stunPrimary.address().port, altPort: stunAlt.address().port },
  })
  cleanup.add(() => engine2.stop())

  const joined2 = await engine2.joinNetwork(`zr-net+insecure://127.0.0.1:${gateway.port}/${NET_ID}#join-key`)
  assert.equal(joined2.ok, true)
  await waitFor(() => engine2.status().natType === 'symmetric', 'local natType updated to symmetric', 4000)
  const peerCoord = generatePeerIdentity()
  assert.equal(
    engine2.status().peers.some((p) => p.nodeId === peerCoord.nodeId),
    false,
    'coordinate target is not part of the welcome peer list',
  )
  gateway.send({
    type: 'punch-coordinate',
    peerNodeId: peerCoord.nodeId,
    publicKeyHex: peerCoord.publicKeyHex,
    natType: 'symmetric',
    lanEndpoints: [],
    reflexiveEndpoint: '198.51.100.44:55555',
  })
  await waitFor(() => telemetry2.includes('punch_symmetric_mismatch'), 'punch_symmetric_mismatch emitted', 4000)
  const st2 = engine2.status()
  assert.equal(st2.stunProbeStatus, 'ok')
  const pCoord = st2.peers.find((p) => p.nodeId === peerCoord.nodeId)
  assert.ok(pCoord, 'punch-coordinate announced a brand-new peer')
  assert.equal(pCoord.natType, 'symmetric', 'coordinate-carried NAT type reached the member record')
  assert.ok(st2.punchCounters.symmetricMismatches >= 1)
})

test('stage diagnostics: one SimulatedNat link drop emits exactly one udp_keepalive_timeout (no duplicate demote/lost errors) and preserves lastDirectDemoteReason', async (t) => {
  const cleanup = createCleanupStack(t)
  const gateway = await startFakeWsGateway({ challenge: true })
  cleanup.add(() => gateway.close())
  const stunSock = dgram.createSocket('udp4')
  await new Promise((r) => stunSock.bind(0, '127.0.0.1', r))
  cleanup.add(() => { try { stunSock.close() } catch {} })
  stunSock.on('message', (msg, rinfo) => {
    let parsed
    try { parsed = JSON.parse(msg.toString('utf8')) } catch { return }
    if (parsed.type !== 'stun-probe') return
    stunSock.send(Buffer.from(JSON.stringify({
      type: 'stun-reply',
      nonce: parsed.nonce,
      reflexiveIp: rinfo.address,
      reflexivePort: rinfo.port,
      natType: 'unknown',
    })), rinfo.port, rinfo.address)
  })

  const natA = new SimulatedNat({ type: 'port-restricted-cone' })
  const natB = new SimulatedNat({ type: 'port-restricted-cone' })
  const sockA = await natA.createClientSocket('engine-a')
  const sockB = await natB.createClientSocket('peer-b')
  cleanup.add(async () => {
    try { sockA.close() } catch {}
    try { sockB.close() } catch {}
    await natA.close()
    await natB.close()
  })

  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'zr-keepalive-')), 'state.json')
  cleanup.rmTempDir(path.dirname(stateFile))
  const identityA = ensurePeerIdentity(stateFile)
  const identityB = generatePeerIdentity()
  const clockA = manualClock()
  const clockB = manualClock()
  const telemetry = []

  // Discover B's NAT external endpoint via STUN first
  const { probeStunNatType } = require('../lib/peer/punch.js')
  const probeB = await probeStunNatType({
    primaryHost: '127.0.0.1',
    primaryPort: stunSock.address().port,
    networkId: NET_ID,
    identity: identityB,
    timeoutMs: 500,
    socket: sockB,
  })
  assert.ok(probeB.reflexiveEndpoint)

  const mgrB = new PeerPunchManager({
    networkId: NET_ID,
    identity: identityB,
    socket: sockB,
    clock: clockB,
    interfaces: () => ({}),
    keepAliveMs: KEEPALIVE_MS,
    keepAliveLostFrames: 3,
    reprobeIntervalMs: 60_000,
  })
  await mgrB.ready()
  cleanup.add(() => mgrB.close())

  gateway.welcome = authorizedWelcome({
    peerDirectMaxRttMs: 0,
    peers: [
      {
        nodeId: identityB.nodeId,
        publicKeyHex: identityB.publicKeyHex,
        name: 'direct-peer',
        lanEndpoints: [],
        reflexiveEndpoint: probeB.reflexiveEndpoint,
        natType: 'cone',
        connSeq: 1,
      },
    ],
  })

  const engine = createPeerEngine({
    stateFile,
    identity: identityA,
    relayPool: fakePool(),
    relayHandler: () => undefined,
    relaySecret: () => 'secret',
    serverName: () => 'keepalive-node',
    networkInterfaces: () => ({}),
    onTelemetryError: (ev) => telemetry.push(ev.errorCode),
    udpSocket: sockA,
    clock: clockA,
    directMaxRttMs: () => 0,
    udpProbe: { primaryPort: stunSock.address().port },
    punch: {
      keepAliveMs: KEEPALIVE_MS,
      keepAliveLostFrames: 3,
      pingRetryDelayMs: 1000,
      reprobeIntervalMs: 60_000,
    },
  })
  cleanup.add(() => engine.stop())

  const joined = await engine.joinNetwork(`zr-net+insecure://127.0.0.1:${gateway.port}/${NET_ID}#join-key`)
  assert.equal(joined.ok, true)
  await waitFor(() => engine.status().gatewayState === 'authorized' && natA.externalEndpoints().length > 0, 'authorized with STUN')

  // B starts punching A's NAT external endpoint
  mgrB.beginPunch({
    peerNodeId: identityA.nodeId,
    peerPublicKeyHex: identityA.publicKeyHex,
    lanEndpoints: [],
    reflexiveEndpoint: natA.externalEndpoints()[0],
  })
  const establishDeadline = Date.now() + 5000
  for (;;) {
    const p = engine.status().peers[0]?.path
    if (p === 'p2p' || p === 'lan') break
    assert.ok(Date.now() < establishDeadline, 'direct path established through SimulatedNat')
    clockA.advance(100)
    clockB.advance(100)
    await sleep(5)
  }

  // Expire NAT A's mapping mid-session -> keepalive pings go unanswered
  await natA.expireMappings()
  const dropDeadline = Date.now() + 5000
  for (;;) {
    const st = engine.status()
    // The keepalive detector reports the drop, then the punch loss deadline
    // clears directDemoted; both must land before the assertions below.
    if (telemetry.includes('udp_keepalive_timeout') && st.peers[0]?.directDemoted === false) break
    assert.ok(Date.now() < dropDeadline, 'keepalive timeout and punch loss observed after NAT mapping expiry')
    clockA.advance(KEEPALIVE_MS)
    await sleep(5)
  }

  const dropCodes = telemetry.filter((code) => [
    'udp_keepalive_timeout',
    'direct_demoted_path_lost',
    'direct_lost',
  ].includes(code))
  assert.deepEqual(dropCodes, ['udp_keepalive_timeout'], 'one link drop reports exactly one error event')
  assert.ok(!telemetry.includes('ws_keepalive_timeout'), 'must not emit ws_keepalive_timeout for UDP keepalive')

  const stLost = engine.status()
  assert.equal(stLost.peers[0].directDemoted, false)
  assert.equal(stLost.peers[0].directDemoteReason, null)
  assert.equal(stLost.peers[0].lastDirectDemoteReason, 'path-lost')
  assert.ok(stLost.punchCounters.directDemotions.pathLost >= 1)
  assert.ok(stLost.punchCounters.directLost >= 1)
  assert.ok(stLost.punchCounters.udpKeepaliveTimeouts >= 1)
})

const { buildPeerHandshakeEnvelope, generateEphemeralX25519 } = require('../lib/peer/crypto.js')

async function startSymmetricStunPair(cleanup) {
  const primary = dgram.createSocket('udp4')
  const alt = dgram.createSocket('udp4')
  await Promise.all([
    new Promise((resolve) => primary.bind(0, '127.0.0.1', resolve)),
    new Promise((resolve) => alt.bind(0, '127.0.0.1', resolve)),
  ])
  cleanup.add(() => { try { primary.close() } catch {} })
  cleanup.add(() => { try { alt.close() } catch {} })
  const reply = (sock, offset) => (msg, rinfo) => {
    let parsed
    try { parsed = JSON.parse(msg.toString('utf8')) } catch { return }
    if (parsed.type !== 'stun-probe') return
    const port = offset === 0
      ? rinfo.port
      : (rinfo.port <= 65435 ? rinfo.port + offset : rinfo.port - offset)
    sock.send(Buffer.from(JSON.stringify({
      type: 'stun-reply',
      nonce: parsed.nonce,
      reflexiveIp: '127.0.0.1',
      reflexivePort: port,
      natType: 'unknown',
    })), rinfo.port, rinfo.address)
  }
  primary.on('message', reply(primary, 0))
  alt.on('message', reply(alt, 100))
  return { primaryPort: primary.address().port, altPort: alt.address().port }
}

test('stage diagnostics: duplicate punch coordinates count one attempt, and reprobe plus idle HELLO revival keep attempts matched to fallbacks', async (t) => {
  const cleanup = createCleanupStack(t)
  const gateway = await startFakeWsGateway({ challenge: true })
  cleanup.add(() => gateway.close())
  const peer = generatePeerIdentity()
  const sock1 = await openUdp()
  const sock2 = await openUdp()
  const sock3 = await openUdp()
  cleanup.add(() => { try { sock1.close() } catch {} })
  cleanup.add(() => { try { sock2.close() } catch {} })
  cleanup.add(() => { try { sock3.close() } catch {} })
  const endpointOf = (sock) => `127.0.0.1:${sock.address().port}`
  gateway.welcome = authorizedWelcome({
    peers: [{
      nodeId: peer.nodeId,
      publicKeyHex: peer.publicKeyHex,
      name: 'attempt-peer',
      lanEndpoints: [endpointOf(sock1)],
      reflexiveEndpoint: null,
      natType: 'unknown',
      connSeq: 1,
    }],
  })
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'zr-attempts-')), 'state.json')
  cleanup.rmTempDir(path.dirname(stateFile))
  const identity = ensurePeerIdentity(stateFile)
  const engineSock = await openUdp()
  cleanup.add(() => { try { engineSock.close() } catch {} })
  const clock = manualClock(1000)
  const telemetry = []
  const engine = createPeerEngine({
    stateFile,
    identity,
    relayPool: fakePool(),
    relayHandler: () => undefined,
    relaySecret: () => 'secret',
    serverName: () => 'attempt-node',
    networkInterfaces: () => ({}),
    udpSocket: engineSock,
    clock,
    udpProbe: null,
    onTelemetryError: (ev) => telemetry.push(ev.errorCode),
    punch: { reprobeInitialDelaysMs: [5000, 15000] },
  })
  cleanup.add(() => engine.stop())

  const joined = await engine.joinNetwork(`zr-net+insecure://127.0.0.1:${gateway.port}/${NET_ID}#join-key`)
  assert.equal(joined.ok, true)
  await waitFor(
    () => engine.status().gatewayState === 'authorized' && engine.status().peers.length === 1,
    'peer announced',
  )
  assert.equal(engine.status().punchCounters.punchAttempts, 1, 'the welcome punch starts the first cycle')

  // Two punch-coordinate messages for the same live peer add endpoints (each
  // produces a HELLO on the new endpoint, proving delivery) without starting
  // a new cycle.
  const helloSeen = { sock2: false, sock3: false }
  const watchHello = (sock, key) => sock.on('message', (msg) => {
    try {
      if (JSON.parse(msg.toString('utf8')).kind === 'zr-hello') helloSeen[key] = true
    } catch {}
  })
  watchHello(sock2, 'sock2')
  watchHello(sock3, 'sock3')
  gateway.send({
    type: 'punch-coordinate',
    peerNodeId: peer.nodeId,
    publicKeyHex: peer.publicKeyHex,
    natType: 'unknown',
    lanEndpoints: [endpointOf(sock1), endpointOf(sock2)],
    reflexiveEndpoint: null,
  })
  await waitFor(() => helloSeen.sock2, 'first coordinate produced a HELLO on the added endpoint')
  gateway.send({
    type: 'punch-coordinate',
    peerNodeId: peer.nodeId,
    publicKeyHex: peer.publicKeyHex,
    natType: 'unknown',
    lanEndpoints: [endpointOf(sock1), endpointOf(sock2), endpointOf(sock3)],
    reflexiveEndpoint: null,
  })
  await waitFor(() => helloSeen.sock3, 'second coordinate produced a HELLO on the added endpoint')
  assert.equal(engine.status().punchCounters.punchAttempts, 1, 'duplicate coordinates on a live window count one attempt')

  clock.advance(1100)
  assert.equal(engine.status().punchCounters.punchFallbacks, 1, 'window expiration counts one fallback')
  assert.equal(engine.status().punchCounters.helloTimeouts, 1)

  clock.advance(5000)
  assert.equal(engine.status().punchCounters.punchAttempts, 2, 'the scheduled reprobe starts exactly one attempt')
  clock.advance(1100)
  assert.equal(engine.status().punchCounters.punchFallbacks, 2, 'the reprobed window expires once')

  const acks = []
  sock1.on('message', (msg) => {
    try {
      if (JSON.parse(msg.toString('utf8')).kind === 'zr-hello-ack') acks.push(msg)
    } catch {}
  })
  const eph = generateEphemeralX25519()
  const hello = buildPeerHandshakeEnvelope({
    kind: 'hello',
    networkId: NET_ID,
    identity: peer,
    selfEphPubHex: eph.publicKeyHex,
    peerNodeId: identity.nodeId,
    peerEphPubHex: null,
    nonce: crypto.randomBytes(8).toString('hex'),
    timestamp: Date.now(),
  })
  sock1.send(hello, engineSock.address().port, '127.0.0.1')
  await waitFor(() => acks.length === 1, 'the idle session answered the inbound HELLO')
  assert.equal(engine.status().punchCounters.punchAttempts, 3, 'idle HELLO revival starts exactly one attempt')
  clock.advance(1100)
  const st = engine.status()
  assert.equal(st.punchCounters.punchFallbacks, 3, 'every started cycle ends in one fallback')
  assert.equal(st.punchCounters.punchAttempts, 3, 'attempts match fallbacks once the window is idle again')
})

test('stage diagnostics: symmetric+symmetric with zero candidates reports zero-candidates, not symmetric-mismatch', async (t) => {
  const cleanup = createCleanupStack(t)
  const gateway = await startFakeWsGateway({ challenge: true })
  cleanup.add(() => gateway.close())
  const stun = await startSymmetricStunPair(cleanup)
  const peer = generatePeerIdentity()
  gateway.welcome = authorizedWelcome({
    peers: [{
      nodeId: peer.nodeId,
      publicKeyHex: peer.publicKeyHex,
      name: 'sym-zero',
      lanEndpoints: [],
      reflexiveEndpoint: null,
      natType: 'symmetric',
      connSeq: 1,
    }],
  })
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'zr-sym-zero-')), 'state.json')
  cleanup.rmTempDir(path.dirname(stateFile))
  const identity = ensurePeerIdentity(stateFile)
  const engineSock = await openUdp()
  cleanup.add(() => { try { engineSock.close() } catch {} })
  const clock = manualClock(1000)
  const telemetry = []
  const engine = createPeerEngine({
    stateFile,
    identity,
    relayPool: fakePool(),
    relayHandler: () => undefined,
    relaySecret: () => 'secret',
    serverName: () => 'sym-zero-node',
    networkInterfaces: () => ({}),
    udpSocket: engineSock,
    clock,
    udpProbe: { primaryPort: stun.primaryPort, altPort: stun.altPort },
    onTelemetryError: (ev) => telemetry.push(ev.errorCode),
  })
  cleanup.add(() => engine.stop())

  const joined = await engine.joinNetwork(`zr-net+insecure://127.0.0.1:${gateway.port}/${NET_ID}#join-key`)
  assert.equal(joined.ok, true)
  await waitFor(
    () => engine.status().gatewayState === 'authorized'
      && engine.status().natType === 'symmetric'
      && engine.status().peers.length === 1,
    'symmetric local NAT and peer ready',
  )
  clock.advance(1100)
  const st = engine.status()
  assert.ok(telemetry.includes('punch_zero_candidates'), 'observed zero candidates outranks the symmetric heuristic')
  assert.ok(!telemetry.includes('punch_symmetric_mismatch'), 'symmetric heuristic must not overwrite observed evidence')
  assert.equal(st.punchCounters.zeroCandidatePunches, 1)
  assert.equal(st.punchCounters.symmetricMismatches, 0)
})

test('stage diagnostics: symmetric+symmetric with an observed HELLO reports ack-timeout, not symmetric-mismatch', async (t) => {
  const cleanup = createCleanupStack(t)
  const gateway = await startFakeWsGateway({ challenge: true })
  cleanup.add(() => gateway.close())
  const stun = await startSymmetricStunPair(cleanup)
  const peer = generatePeerIdentity()
  const remote = await openUdp()
  cleanup.add(() => { try { remote.close() } catch {} })
  const remoteEndpoint = `127.0.0.1:${remote.address().port}`
  gateway.welcome = authorizedWelcome({
    peers: [{
      nodeId: peer.nodeId,
      publicKeyHex: peer.publicKeyHex,
      name: 'sym-hello',
      lanEndpoints: [],
      reflexiveEndpoint: remoteEndpoint,
      natType: 'symmetric',
      connSeq: 1,
    }],
  })
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'zr-sym-hello-')), 'state.json')
  cleanup.rmTempDir(path.dirname(stateFile))
  const identity = ensurePeerIdentity(stateFile)
  const engineSock = await openUdp()
  cleanup.add(() => { try { engineSock.close() } catch {} })
  const clock = manualClock(1000)
  const telemetry = []
  const engine = createPeerEngine({
    stateFile,
    identity,
    relayPool: fakePool(),
    relayHandler: () => undefined,
    relaySecret: () => 'secret',
    serverName: () => 'sym-hello-node',
    networkInterfaces: () => ({}),
    udpSocket: engineSock,
    clock,
    udpProbe: { primaryPort: stun.primaryPort, altPort: stun.altPort },
    onTelemetryError: (ev) => telemetry.push(ev.errorCode),
  })
  cleanup.add(() => engine.stop())

  const joined = await engine.joinNetwork(`zr-net+insecure://127.0.0.1:${gateway.port}/${NET_ID}#join-key`)
  assert.equal(joined.ok, true)
  await waitFor(
    () => engine.status().gatewayState === 'authorized'
      && engine.status().natType === 'symmetric'
      && engine.status().peers.length === 1,
    'symmetric local NAT and peer ready',
  )
  const acks = []
  remote.on('message', (msg) => {
    try {
      if (JSON.parse(msg.toString('utf8')).kind === 'zr-hello-ack') acks.push(msg)
    } catch {}
  })
  const eph = generateEphemeralX25519()
  const hello = buildPeerHandshakeEnvelope({
    kind: 'hello',
    networkId: NET_ID,
    identity: peer,
    selfEphPubHex: eph.publicKeyHex,
    peerNodeId: identity.nodeId,
    peerEphPubHex: null,
    nonce: crypto.randomBytes(8).toString('hex'),
    timestamp: Date.now(),
  })
  remote.send(hello, engineSock.address().port, '127.0.0.1')
  await waitFor(() => acks.length === 1, 'the engine observed the signed HELLO')
  clock.advance(1100)
  const st = engine.status()
  assert.ok(telemetry.includes('punch_ack_timeout'), 'observed HELLO outranks the symmetric heuristic')
  assert.ok(!telemetry.includes('punch_symmetric_mismatch'), 'symmetric heuristic must not overwrite observed evidence')
  assert.equal(st.punchCounters.ackTimeouts, 1)
  assert.equal(st.punchCounters.symmetricMismatches, 0)
})

test('stage diagnostics: a welcome without usable STUN ports reports unavailable without failures or periodic re-probes', async (t) => {
  const cleanup = createCleanupStack(t)
  const gateway = await startFakeWsGateway({ challenge: true })
  cleanup.add(() => gateway.close())
  gateway.welcome = authorizedWelcome()
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'zr-stun-none-')), 'state.json')
  cleanup.rmTempDir(path.dirname(stateFile))
  const identity = ensurePeerIdentity(stateFile)
  const clock = manualClock(1000)
  const telemetry = []
  const engine = createPeerEngine({
    stateFile,
    identity,
    relayPool: fakePool(),
    relayHandler: () => undefined,
    relaySecret: () => 'secret',
    serverName: () => 'no-stun-node',
    networkInterfaces: () => ({}),
    clock,
    pathReportMs: 1000,
    onTelemetryError: (ev) => telemetry.push(ev.errorCode),
  })
  cleanup.add(() => engine.stop())

  const joined = await engine.joinNetwork(`zr-net+insecure://127.0.0.1:${gateway.port}/${NET_ID}#join-key`)
  assert.equal(joined.ok, true)
  await waitFor(() => engine.status().gatewayState === 'authorized', 'authorized')
  await waitFor(() => engine.status().stunProbeStatus === 'unavailable', 'stun probe marked unavailable')

  // 60s of virtual time in 1s steps runs every path-report tick.
  for (let i = 0; i < 60; i++) {
    clock.advance(1000)
    await sleep(1)
  }
  const st = engine.status()
  assert.equal(st.stunProbeStatus, 'unavailable')
  assert.equal(st.stunProbeLatencyMs, null)
  assert.equal(st.punchCounters.stunProbes, 0, 'no probe was attempted without usable STUN ports')
  assert.equal(st.punchCounters.stunFailures, 0, 'a missing STUN configuration is not a probe failure')
  assert.ok(!telemetry.includes('stun_probe_failed'), 'no stun_probe_failed emission over 60s of ticks')
})

test('stage diagnostics: stunProbeLatencyMs follows the injected clock and ignores wall-clock delay', async (t) => {
  const cleanup = createCleanupStack(t)
  const gateway = await startFakeWsGateway({ challenge: true })
  cleanup.add(() => gateway.close())
  const stunSock = dgram.createSocket('udp4')
  await new Promise((resolve) => stunSock.bind(0, '127.0.0.1', resolve))
  cleanup.add(() => { try { stunSock.close() } catch {} })
  gateway.welcome = authorizedWelcome()
  const clock = manualClock(5000)
  let probes = 0
  stunSock.on('message', (msg, rinfo) => {
    let parsed
    try { parsed = JSON.parse(msg.toString('utf8')) } catch { return }
    if (parsed.type !== 'stun-probe') return
    probes += 1
    const reply = () => stunSock.send(Buffer.from(JSON.stringify({
      type: 'stun-reply',
      nonce: parsed.nonce,
      reflexiveIp: '203.0.113.9',
      reflexivePort: rinfo.port,
      natType: 'unknown',
    })), rinfo.port, rinfo.address)
    // 25ms virtual latency, 45ms real wall-clock delay.
    clock.advance(25)
    setTimeout(reply, 45)
  })
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'zr-stun-latency-')), 'state.json')
  cleanup.rmTempDir(path.dirname(stateFile))
  const identity = ensurePeerIdentity(stateFile)
  const engine = createPeerEngine({
    stateFile,
    identity,
    relayPool: fakePool(),
    relayHandler: () => undefined,
    relaySecret: () => 'secret',
    serverName: () => 'latency-node',
    networkInterfaces: () => ({}),
    clock,
    stunProbeTimeoutMs: 400,
    udpProbe: { primaryPort: stunSock.address().port },
  })
  cleanup.add(() => engine.stop())

  const joined = await engine.joinNetwork(`zr-net+insecure://127.0.0.1:${gateway.port}/${NET_ID}#join-key`)
  assert.equal(joined.ok, true)
  await waitFor(() => engine.status().stunProbeStatus === 'ok', 'stun probe ok', 4000)
  const st = engine.status()
  assert.equal(probes, 1)
  assert.equal(st.stunProbeLatencyMs, 25, 'latency comes from the injected clock, not wall-clock Date.now()')
})

test('SimulatedNat: close() tracks and closes every client socket and rejects createClientSocket afterwards', async () => {
  const nat = new SimulatedNat({ type: 'full-cone' })
  const s1 = await nat.createClientSocket('c1')
  const s2 = await nat.createClientSocket('c2')
  const s3 = await nat.createClientSocket('c3')
  assert.equal(nat.stats.clientSocketsOpen, 3)
  let s1Closed = 0
  s1.on('close', () => { s1Closed += 1 })
  await nat.close()
  assert.equal(nat.stats.clientSocketsOpen, 0, 'nat.close() releases every tracked client socket')
  assert.equal(s1Closed, 1, 'a teardown emits close on the client wrapper')
  await assert.rejects(() => nat.createClientSocket('late'), /NAT closed/)
  await new Promise((resolve) => s2.close(resolve))
  await nat.close()
  assert.equal(nat.stats.clientSocketsOpen, 0, 'closing an already-closed client or NAT stays idempotent')
  await new Promise((resolve) => s3.close(resolve))
})

test('createPeerEngine: destructured status() and stop() work as standalone callbacks and stop() is idempotent', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-engine-callback-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const stateFile = path.join(dir, 'state.json')
  const identity = ensurePeerIdentity(stateFile)
  const engine = createPeerEngine({
    stateFile,
    identity,
    relayPool: fakePool(),
    relayHandler: () => undefined,
    relaySecret: () => 'secret',
    serverName: () => 'callback-node',
    networkInterfaces: () => ({}),
    clock: manualClock(1000),
  })

  const { status, stop } = engine
  const before = status()
  assert.equal(before.nodeId, identity.nodeId)
  assert.equal(before.gatewayState, 'unconfigured')

  stop()
  stop()

  const after = status()
  assert.equal(after.nodeId, identity.nodeId)
  assert.equal(after.gatewayState, 'unconfigured')
})

test('deterministic stop: cancels pending control-channel reconnect backoff so no further reconnects occur', async (t) => {
  const cleanup = createCleanupStack(t)
  const gateway = await startFakeWsGateway({ challenge: true })
  cleanup.add(() => gateway.close())
  gateway.welcome = authorizedWelcome()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-stop-reconnect-'))
  cleanup.rmTempDir(dir)
  const stateFile = path.join(dir, 'state.json')
  const identity = ensurePeerIdentity(stateFile)
  const clock = manualClock(1000)

  const engine = createPeerEngine({
    stateFile,
    identity,
    relayPool: fakePool(),
    relayHandler: () => undefined,
    relaySecret: () => 'secret',
    serverName: () => 'reconnect-stop-node',
    networkInterfaces: () => ({}),
    clock,
    wsReconnectBaseMs: 200,
    pathReportMs: 60_000,
  })
  cleanup.add(() => engine.stop())

  const joined = await engine.joinNetwork(`zr-net+insecure://127.0.0.1:${gateway.port}/${NET_ID}#join-key`)
  assert.equal(joined.ok, true)
  await waitFor(() => engine.status().gatewayState === 'authorized' && gateway.upgradeCount() === 1, 'initial auth')

  // First drop verifies reconnect scheduling fires deterministically on clock advance.
  gateway.dropCurrentConnection()
  await waitFor(() => engine.status().gatewayState === 'offline' && clock.pendingCount() > 0, 'first reconnect timer armed')
  clock.advance(250)
  await waitFor(() => engine.status().gatewayState === 'authorized' && gateway.upgradeCount() === 2, 'reconnected after backoff')

  // Second drop leaves a reconnect timer pending; stop() must cancel it completely.
  gateway.dropCurrentConnection()
  await waitFor(() => engine.status().gatewayState === 'offline' && clock.pendingCount() > 0, 'second reconnect timer armed')
  const upgradesBeforeStop = gateway.upgradeCount()
  assert.equal(upgradesBeforeStop, 2)

  engine.stop()
  assert.equal(clock.pendingCount(), 0, 'stop() must clear pending reconnect timer')

  clock.advance(60_000)
  await sleep(30)
  assert.equal(gateway.upgradeCount(), upgradesBeforeStop, 'no further reconnects after stop()')
})

test('deterministic stop: cancels pending STUN refresh and punch scheduling so no further probes or sends occur', async (t) => {
  const cleanup = createCleanupStack(t)
  const gateway = await startFakeWsGateway({ challenge: true })
  cleanup.add(() => gateway.close())
  const stunSock = dgram.createSocket('udp4')
  await new Promise((resolve) => stunSock.bind(0, '127.0.0.1', resolve))
  cleanup.add(() => { try { stunSock.close() } catch {} })
  const remoteSock = dgram.createSocket('udp4')
  await new Promise((resolve) => remoteSock.bind(0, '127.0.0.1', resolve))
  cleanup.add(() => { try { remoteSock.close() } catch {} })

  let stunProbes = 0
  stunSock.on('message', (msg, rinfo) => {
    let parsed
    try { parsed = JSON.parse(msg.toString('utf8')) } catch { return }
    if (parsed.type !== 'stun-probe') return
    stunProbes += 1
    stunSock.send(Buffer.from(JSON.stringify({
      type: 'stun-reply',
      nonce: parsed.nonce,
      reflexiveIp: '203.0.113.10',
      reflexivePort: rinfo.port,
      natType: 'full-cone',
    })), rinfo.port, rinfo.address)
  })

  let remotePackets = 0
  remoteSock.on('message', () => { remotePackets += 1 })

  gateway.welcome = authorizedWelcome()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-stop-stun-punch-'))
  cleanup.rmTempDir(dir)
  const stateFile = path.join(dir, 'state.json')
  const identity = ensurePeerIdentity(stateFile)
  const peerActive = generatePeerIdentity()
  const peerDelayed = generatePeerIdentity()
  const clock = manualClock(1000)

  const engine = createPeerEngine({
    stateFile,
    identity,
    relayPool: fakePool(),
    relayHandler: () => undefined,
    relaySecret: () => 'secret',
    serverName: () => 'stun-punch-stop-node',
    networkInterfaces: () => ({}),
    clock,
    pathReportMs: 1000,
    stunKeepFreshMs: 5000,
    stunProbeTimeoutMs: 200,
    udpProbe: { primaryPort: stunSock.address().port },
  })
  cleanup.add(() => engine.stop())

  const joined = await engine.joinNetwork(`zr-net+insecure://127.0.0.1:${gateway.port}/${NET_ID}#join-key`)
  assert.equal(joined.ok, true)
  await waitFor(() => engine.status().gatewayState === 'authorized' && engine.status().stunProbeStatus === 'ok', 'initial stun ok')
  assert.equal(stunProbes, 1)

  // Advance virtual clock past nextStunRefreshAt (15s floor) to confirm periodic STUN refresh is active.
  for (let i = 0; i < 16; i += 1) {
    clock.advance(1000)
    await sleep(1)
  }
  await waitFor(() => stunProbes >= 2, 'periodic STUN refresh fired')

  const remoteEndpoint = `127.0.0.1:${remoteSock.address().port}`
  // Start an immediate punch (arms punch retry timers) and a delayed punch-coordinate (arms pendingPunchTimers).
  gateway.send({
    type: 'punch-coordinate',
    peerNodeId: peerActive.nodeId,
    publicKeyHex: peerActive.publicKeyHex,
    lanEndpoints: [remoteEndpoint],
    reflexiveEndpoint: remoteEndpoint,
    natType: 'full-cone',
    startAfterMs: 0,
  })
  await waitFor(() => remotePackets >= 1, 'initial punch packet sent')

  const delayedTargetAt = clock.now() + 300
  gateway.send({
    type: 'punch-coordinate',
    peerNodeId: peerDelayed.nodeId,
    publicKeyHex: peerDelayed.publicKeyHex,
    lanEndpoints: [remoteEndpoint],
    reflexiveEndpoint: remoteEndpoint,
    natType: 'full-cone',
    startAfterMs: 300,
  })
  await waitFor(() => clock.pendingTimes().includes(delayedTargetAt), 'delayed punch-coordinate timer armed')
  assert.ok(clock.pendingCount() >= 2, 'multiple timers pending before stop()')

  engine.stop()
  assert.equal(clock.pendingCount(), 0, 'stop() must cancel all STUN, punch, and delayed coordinate timers')
  await sleep(20)
  const probesAfterStop = stunProbes
  const packetsAfterStop = remotePackets

  for (let i = 0; i < 60; i += 1) {
    clock.advance(1000)
  }
  await sleep(30)

  assert.equal(stunProbes, probesAfterStop, 'no further STUN probes after stop()')
  assert.equal(remotePackets, packetsAfterStop, 'no further scheduled punch sends after stop()')
  assert.equal(clock.pendingCount(), 0, 'no timers re-armed after advancing clock post-stop')
})

test('active-endpoint-aware re-anchoring: LAN direct preserves session and RTT across reflexive rotation and explicit null clear', async (t) => {
  const env = await buildRttPair(t, { cap: 300 })
  await env.waitReady()
  await env.sample(50)
  await env.sample(50)
  assert.equal(env.peerOf().path, 'lan')
  assert.equal(env.peerOf().directRttMs, 50)

  env.gateway.send({
    type: 'punch-coordinate',
    peerNodeId: env.identityB.nodeId,
    publicKeyHex: env.identityB.publicKeyHex,
    lanEndpoints: [endpointOf(env.socketB)],
    reflexiveEndpoint: '203.0.113.5:4000',
  })
  await waitFor(() => env.logs.some((l) => l.includes(`beginPunch(${env.identityB.nodeId}) candidates=2 `)), 'initial reflexive synced')

  // Rotate reflexiveEndpoint from old -> new: active LAN endpoint is unaffected, so no re-anchor.
  env.logs.length = 0
  env.gateway.send({
    type: 'punch-coordinate',
    peerNodeId: env.identityB.nodeId,
    publicKeyHex: env.identityB.publicKeyHex,
    lanEndpoints: [endpointOf(env.socketB)],
    reflexiveEndpoint: '203.0.113.5:4001',
  })
  await waitFor(() => env.logs.some((l) => l.includes(`beginPunch(${env.identityB.nodeId}) candidates=2 `)), 'rotated reflexive synced')
  await sleep(30)
  assert.equal(env.logs.some((l) => l.includes('re-anchored')), false, 'reflexive rotation must not re-anchor healthy LAN direct')
  assert.equal(env.peerOf().path, 'lan')
  assert.equal(env.peerOf().directRttMs, 50)

  // Explicit reflexiveEndpoint: null clears stale reflexive without re-anchoring healthy LAN direct.
  env.logs.length = 0
  env.gateway.send({
    type: 'punch-coordinate',
    peerNodeId: env.identityB.nodeId,
    publicKeyHex: env.identityB.publicKeyHex,
    lanEndpoints: [endpointOf(env.socketB)],
    reflexiveEndpoint: null,
  })
  await waitFor(() => env.logs.some((l) => l.includes(`beginPunch(${env.identityB.nodeId}) candidates=1 `)), 'explicit null cleared reflexive')
  await sleep(30)
  assert.equal(env.logs.some((l) => l.includes('re-anchored')), false, 'clearing unused reflexiveEndpoint must not re-anchor healthy LAN direct')
  assert.equal(env.peerOf().path, 'lan')
  assert.equal(env.peerOf().directRttMs, 50)

  // Replacing the active LAN endpoint still triggers immediate re-anchoring.
  env.logs.length = 0
  env.gateway.send({
    type: 'punch-coordinate',
    peerNodeId: env.identityB.nodeId,
    publicKeyHex: env.identityB.publicKeyHex,
    lanEndpoints: ['127.0.0.1:1'],
    reflexiveEndpoint: null,
  })
  await waitFor(() => env.logs.some((l) => l.includes('re-anchored') && l.includes('endpoints changed')), 'active endpoint removal re-anchors')
  assert.equal(env.peerOf().path, 'relay')
  assert.equal(env.peerOf().directRttMs, null)
})

test('active-endpoint-aware re-anchoring: symmetric NAT direct on non-reflexive active endpoint survives reflexive rotation', async (t) => {
  const cleanup = createCleanupStack(t)
  const env = await startManualClockEngine(cleanup, { welcome: authorizedWelcome({ peerDirectMaxRttMs: 0 }) })
  const sockB = await openUdp()
  const idB = generatePeerIdentity()
  const mgrB = new PeerPunchManager({
    networkId: NET_ID,
    identity: idB,
    socket: sockB,
    clock: env.clock,
    keepAliveMs: KEEPALIVE_MS,
    keepAliveLostFrames: 3,
    reprobeIntervalMs: 800,
  })
  await mgrB.ready()
  cleanup.add(async () => {
    const closed = waitClose(sockB)
    mgrB.close()
    await closed
  })

  // Peer advertises no LAN endpoints and a symmetric NAT reflexiveEndpoint that differs from the
  // actual predicted/roamed active UDP endpoint (`endpointOf(sockB)`).
  env.gateway.send({
    type: 'peer-joined',
    nodeId: idB.nodeId,
    publicKeyHex: idB.publicKeyHex,
    name: 'sym-peer',
    lanEndpoints: [],
    reflexiveEndpoint: '198.51.100.10:41000',
    natType: 'symmetric',
    portDelta: 1,
    connSeq: 1,
  })
  await waitFor(() => env.logs.some((l) => l.includes(`beginPunch(${idB.nodeId})`)), 'initial punch started')

  // Simulate inbound/predicted-port handshake completing from sockB (activeEndpoint !== reflexiveEndpoint).
  mgrB.beginPunch({
    peerNodeId: env.identity.nodeId,
    peerPublicKeyHex: env.identity.publicKeyHex,
    lanEndpoints: [endpointOf(env.sock)],
    reflexiveEndpoint: null,
  })
  await waitFor(() => env.engine.status().peers.find((p) => p.nodeId === idB.nodeId)?.path === 'lan', 'symmetric direct established')

  // Rotate reflexiveEndpoint from 41000 -> 41050: activeEndpoint (sockB) is unaffected, so stay direct!
  env.logs.length = 0
  env.gateway.send({
    type: 'punch-coordinate',
    peerNodeId: idB.nodeId,
    publicKeyHex: idB.publicKeyHex,
    lanEndpoints: [],
    reflexiveEndpoint: '198.51.100.10:41050',
    natType: 'symmetric',
    portDelta: 1,
    connSeq: 1,
  })
  await waitFor(() => env.logs.some((l) => l.includes(`beginPunch(${idB.nodeId}) candidates=1 `)), 'rotated symmetric reflexive synced')
  await sleep(30)
  assert.equal(env.logs.some((l) => l.includes('re-anchored')), false, 'reflexive rotation must not re-anchor symmetric direct on non-reflexive active endpoint')
  assert.equal(env.engine.status().peers.find((p) => p.nodeId === idB.nodeId)?.path, 'lan')
})

test('active-endpoint-aware re-anchoring: reflexive rotation while punching merges new candidate without re-anchoring or rotating handshake nonce', async (t) => {
  const cleanup = createCleanupStack(t)
  const env = await startManualClockEngine(cleanup)
  const peer = generatePeerIdentity()
  const refSock1 = await openUdp()
  const refSock2 = await openUdp()
  cleanup.add(async () => {
    for (const s of [refSock1, refSock2]) {
      const closed = new Promise((resolve) => s.once('close', resolve))
      try { s.close() } catch { continue }
      await closed
    }
  })

  const nonces1 = []
  const nonces2 = []
  refSock1.on('message', (buf) => {
    try {
      const msg = JSON.parse(buf.toString('utf8'))
      if (msg?.kind === 'zr-hello' && typeof msg.nonce === 'string') nonces1.push(msg.nonce)
    } catch {}
  })
  refSock2.on('message', (buf) => {
    try {
      const msg = JSON.parse(buf.toString('utf8'))
      if (msg?.kind === 'zr-hello' && typeof msg.nonce === 'string') nonces2.push(msg.nonce)
    } catch {}
  })

  env.gateway.send({
    type: 'punch-coordinate',
    peerNodeId: peer.nodeId,
    publicKeyHex: peer.publicKeyHex,
    lanEndpoints: ['198.51.100.10:5000'],
    reflexiveEndpoint: endpointOf(refSock1),
    natType: 'symmetric',
    portDelta: 1,
  })
  await waitFor(() => nonces1.length >= 1, 'initial hello sent to old reflexive')

  env.logs.length = 0
  env.gateway.send({
    type: 'punch-coordinate',
    peerNodeId: peer.nodeId,
    publicKeyHex: peer.publicKeyHex,
    lanEndpoints: ['198.51.100.10:5000'],
    reflexiveEndpoint: endpointOf(refSock2),
    natType: 'symmetric',
    portDelta: 1,
  })
  await waitFor(() => nonces2.length >= 1, 'merged hello sent to rotated reflexive')
  assert.equal(env.logs.some((l) => l.includes('re-anchored')), false, 'reflexive rotation while punching must not re-anchor')
  assert.equal(nonces2[0], nonces1[0], 'handshake nonce preserved across reflexive rotation while punching')
})

test('lan-endpoints-update: UDP socket recovery reports new port before STUN probe without WS reconnect or duplicates', async (t) => {
  const cleanup = createCleanupStack(t)
  const gateway = await startFakeWsGateway({ challenge: true })
  cleanup.add(() => gateway.close())
  const stunSock = dgram.createSocket('udp4')
  await new Promise((resolve) => stunSock.bind(0, '127.0.0.1', resolve))
  cleanup.add(() => { try { stunSock.close() } catch {} })

  const stunPortsSeen = []
  stunSock.on('message', (msg, rinfo) => {
    let parsed
    try { parsed = JSON.parse(msg.toString('utf8')) } catch { return }
    if (parsed.type !== 'stun-probe') return
    stunPortsSeen.push(rinfo.port)
    stunSock.send(Buffer.from(JSON.stringify({
      type: 'stun-reply',
      nonce: parsed.nonce,
      reflexiveIp: '192.0.2.10',
      reflexivePort: rinfo.port,
      natType: 'public',
    })), rinfo.port, rinfo.address)
  })

  gateway.welcome = authorizedWelcome({ continuityId: CONTINUITY_ID })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-lan-update-recover-'))
  cleanup.rmTempDir(dir)
  const stateFile = path.join(dir, 'state.json')
  const identity = ensurePeerIdentity(stateFile)
  const createdUdp4 = []
  const origCreateSocket = dgram.createSocket.bind(dgram)
  t.mock.method(dgram, 'createSocket', (opts) => {
    const sock = origCreateSocket(opts)
    const type = typeof opts === 'string' ? opts : opts?.type
    if (type === 'udp4') createdUdp4.push(sock)
    return sock
  })
  const clock = manualClock(1000)
  const readNets = () => ({
    lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }],
    en0: [{ address: '192.0.2.10', netmask: '255.255.255.0', family: 'IPv4', mac: '00:11:22:33:44:55', internal: false, cidr: '192.0.2.10/24' }],
  })

  const engine = createPeerEngine({
    stateFile,
    identity,
    relayPool: fakePool(),
    relayHandler: () => undefined,
    relaySecret: () => 'secret',
    serverName: () => 'lan-update-recover-node',
    networkInterfaces: readNets,
    clock,
    pathReportMs: 60_000,
    stunProbeTimeoutMs: 500,
    udpProbe: { primaryPort: stunSock.address().port },
    punch: { enableIpv6: false },
  })
  cleanup.add(() => engine.stop())

  const joined = await engine.joinNetwork(`zr-net+insecure://127.0.0.1:${gateway.port}/${NET_ID}#join-key`)
  assert.equal(joined.ok, true)
  await waitFor(() => engine.status().gatewayState === 'authorized' && stunPortsSeen.length >= 1, 'initial auth + STUN')

  assert.equal(createdUdp4.length, 1)
  const firstSock = createdUdp4[0]
  const oldPort = firstSock.address().port

  const authMsg = gateway.clientMessages.find((m) => m.type === 'auth')
  assert.ok(authMsg !== undefined)
  assert.deepEqual(authMsg.lanEndpoints, [`192.0.2.10:${oldPort}`])
  assert.equal(gateway.clientMessages.filter((m) => m.type === 'lan-endpoints-update').length, 0, 'no redundant update after auth')

  // Trigger fatal UDP error to force PeerPunchManager to bind a replacement socket on a new port.
  const probesBefore = stunPortsSeen.length
  firstSock.emit('error', Object.assign(new Error('simulated socket failure'), { code: 'EBADF' }))

  await waitFor(
    () => gateway.clientMessages.some((m) => m.type === 'lan-endpoints-update') && stunPortsSeen.length > probesBefore,
    'lan-endpoints-update and recovery STUN probe observed',
  )

  const updates = gateway.clientMessages.filter((m) => m.type === 'lan-endpoints-update')
  assert.equal(updates.length, 1, 'exactly one lan-endpoints-update sent on recovery')
  assert.equal(gateway.upgradeCount(), 1, 'WS remained connected without reconnecting')
  const recoveredPort = stunPortsSeen.at(-1)
  assert.notEqual(recoveredPort, oldPort, 'recovery bound a new UDP port')
  assert.deepEqual(updates[0].lanEndpoints, [`192.0.2.10:${recoveredPort}`])

  // Advancing addressWatch without interface changes must not resend lan-endpoints-update.
  clock.advance(500)
  await sleep(20)
  assert.equal(gateway.clientMessages.filter((m) => m.type === 'lan-endpoints-update').length, 1)
})

test('lan-endpoints-update: adding a local interface while WS stays online syncs new candidates without duplicates', async (t) => {
  const cleanup = createCleanupStack(t)
  const gateway = await startFakeWsGateway({ challenge: true })
  cleanup.add(() => gateway.close())

  gateway.welcome = authorizedWelcome({ continuityId: CONTINUITY_ID })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-lan-update-nic-'))
  cleanup.rmTempDir(dir)
  const stateFile = path.join(dir, 'state.json')
  const identity = ensurePeerIdentity(stateFile)
  const injectedSock = await openUdp()
  const port = injectedSock.address().port
  const clock = manualClock(1000)

  let includeEthernet = false
  const readNets = () => ({
    lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }],
    en0: [{ address: '192.0.2.10', netmask: '255.255.255.0', family: 'IPv4', mac: '00:11:22:33:44:55', internal: false, cidr: '192.0.2.10/24' }],
    ...(includeEthernet
      ? {
          en1: [{ address: '198.51.100.20', netmask: '255.255.255.0', family: 'IPv4', mac: '00:11:22:33:44:66', internal: false, cidr: '198.51.100.20/24' }],
        }
      : {}),
  })

  const engine = createPeerEngine({
    stateFile,
    identity,
    relayPool: fakePool(),
    relayHandler: () => undefined,
    relaySecret: () => 'secret',
    serverName: () => 'lan-update-nic-node',
    udpSocket: injectedSock,
    networkInterfaces: readNets,
    clock,
    pathReportMs: 60_000,
    udpProbe: null,
    punch: { enableIpv6: false },
  })
  cleanup.add(() => engine.stop())

  const joined = await engine.joinNetwork(`zr-net+insecure://127.0.0.1:${gateway.port}/${NET_ID}#join-key`)
  assert.equal(joined.ok, true)
  await waitFor(() => engine.status().gatewayState === 'authorized', 'authorized')

  // Unchanged tick must not send lan-endpoints-update.
  clock.advance(500)
  await sleep(20)
  assert.equal(gateway.clientMessages.filter((m) => m.type === 'lan-endpoints-update').length, 0)

  // Add Ethernet/VPN interface while keeping WS local address (127.0.0.1) intact.
  includeEthernet = true
  clock.advance(500)
  await waitFor(
    () => gateway.clientMessages.some((m) => m.type === 'lan-endpoints-update'),
    'lan-endpoints-update sent after NIC addition',
  )

  const updates = gateway.clientMessages.filter((m) => m.type === 'lan-endpoints-update')
  assert.equal(updates.length, 1)
  assert.equal(gateway.upgradeCount(), 1, 'WS remained online across NIC addition')
  assert.deepEqual(updates[0].lanEndpoints, [`192.0.2.10:${port}`, `198.51.100.20:${port}`])

  // Subsequent poll with unchanged interfaces must not resend.
  clock.advance(500)
  await sleep(20)
  assert.equal(gateway.clientMessages.filter((m) => m.type === 'lan-endpoints-update').length, 1)
})

test('local NIC change via addressWatch followed by punch-coordinate preserves healthy direct session, RTT, and emits immediate encrypted PING', async (t) => {
  let includeSecondNic = false
  const readNets = () => ({
    lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }],
    en0: [{ address: '192.0.2.10', netmask: '255.255.255.0', family: 'IPv4', mac: '00:11:22:33:44:55', internal: false, cidr: '192.0.2.10/24' }],
    ...(includeSecondNic
      ? {
          en1: [{ address: '172.17.0.1', netmask: '255.255.0.0', family: 'IPv4', mac: '02:42:ac:11:00:01', internal: false, cidr: '172.17.0.1/16' }],
        }
      : {}),
  })
  const env = await buildRttPair(t, {
    cap: 300,
    welcomeExtra: { continuityId: CONTINUITY_ID },
    engineOptions: { networkInterfaces: readNets },
  })
  await env.waitReady()
  await env.sample(40)
  await env.sample(40)
  assert.equal(env.peerOf().path, 'lan')
  assert.equal(env.peerOf().directRttMs, 40)

  const pingsBeforeWatch = env.sniffA.pings.length
  includeSecondNic = true
  env.clock.advance(500)
  assert.equal(env.sniffA.pings.length, pingsBeforeWatch + 1, 'addressWatch emits immediate encrypted PING on NIC change')
  const probePing = env.sniffA.pings.at(-1)
  assert.equal(probePing.port, env.socketB.address().port, 'probe PING targets established peer endpoint')
  assert.equal(probePing.host, '127.0.0.1')

  env.logs.length = 0
  const pingsBeforeCoord = env.sniffA.pings.length
  env.gateway.send({
    type: 'punch-coordinate',
    peerNodeId: env.identityB.nodeId,
    publicKeyHex: env.identityB.publicKeyHex,
    lanEndpoints: [endpointOf(env.socketB)],
    reflexiveEndpoint: '203.0.113.9:4100',
  })
  await waitFor(
    () => env.logs.some((l) => l.includes(`beginPunch(${env.identityB.nodeId}) candidates=2 `)),
    'punch-coordinate synced candidates non-destructively',
  )
  await sleep(30)

  assert.equal(env.logs.some((l) => l.includes('re-anchored')), false, 'healthy direct session must not re-anchor after NIC change + punch-coordinate')
  assert.equal(env.peerOf().path, 'lan', 'direct LAN path preserved')
  assert.equal(env.peerOf().directRttMs, 40, 'direct RTT preserved without reset')
  assert.equal(
    env.sniffA.pings.length,
    pingsBeforeCoord,
    'addressWatch already consumed the selfLanReanchorEpoch so punch-coordinate in the same epoch does not emit a duplicate probe PING',
  )
})

test('local NIC change first detected in announcePeer probes target and healthy direct siblings once without tearing down, while re-anchoring relay sibling', async (t) => {
  let includeVpn = false
  const readNets = () => ({
    lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }],
    en0: [{ address: '192.0.2.10', netmask: '255.255.255.0', family: 'IPv4', mac: '00:11:22:33:44:55', internal: false, cidr: '192.0.2.10/24' }],
    ...(includeVpn
      ? {
          utun3: [{ address: '198.51.100.42', netmask: '255.255.255.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: '198.51.100.42/24' }],
        }
      : {}),
  })
  const cleanup = createCleanupStack(t)
  const env = await buildRttPair(cleanup, {
    cap: 0,
    welcomeExtra: { continuityId: CONTINUITY_ID },
    engineOptions: {
      networkInterfaces: readNets,
      punch: {
        keepAliveMs: KEEPALIVE_MS,
        keepAliveLostFrames: 3,
        punchWindowMs: 400,
        reprobeInitialDelaysMs: [60_000, 120_000],
        reprobeIntervalMs: 60_000,
        fastConfirmDelayMs: 0,
      },
    },
  })
  await env.waitReady()
  await env.sample(40)
  assert.equal(env.peerOf().path, 'lan')
  assert.equal(env.peerOf().directRttMs, 40)

  // Add a healthy direct sibling C.
  const socketC = await openUdp()
  const identityC = generatePeerIdentity()
  const mgrC = new PeerPunchManager({
    networkId: NET_ID,
    identity: identityC,
    socket: socketC,
    clock: env.clock,
    keepAliveMs: KEEPALIVE_MS,
    keepAliveLostFrames: 3,
    reprobeInitialDelaysMs: [5_000, 15_000],
    reprobeIntervalMs: 800,
  })
  await mgrC.ready()

  // Add a relay-state sibling D (unreachable sink that never completes handshake).
  const sinkD = await openPacketSink(t)
  const identityD = generatePeerIdentity()

  cleanup.add(async () => {
    const closingC = waitClose(socketC)
    mgrC.close()
    await closingC
  })

  mgrC.beginPunch({
    peerNodeId: env.identityA.nodeId,
    peerPublicKeyHex: env.identityA.publicKeyHex,
    lanEndpoints: [],
  })
  env.gateway.send({
    type: 'peer-joined',
    nodeId: identityC.nodeId,
    publicKeyHex: identityC.publicKeyHex,
    name: 'peer-C',
    lanEndpoints: [endpointOf(socketC)],
    reflexiveEndpoint: null,
  })
  await waitFor(
    () => env.engine.status().peers.find((p) => p.nodeId === identityC.nodeId)?.path === 'lan',
    'sibling peer C reached direct LAN',
  )

  env.gateway.send({
    type: 'peer-joined',
    nodeId: identityD.nodeId,
    publicKeyHex: identityD.publicKeyHex,
    name: 'peer-D',
    lanEndpoints: [sinkD.endpoint],
    reflexiveEndpoint: null,
  })
  await waitFor(() => sinkD.packets.length >= 1, 'initial HELLO sent to sibling D')
  // Advance past D's 400ms punch window without crossing keepAliveMs for B and C.
  env.clock.advance(450)
  await sleep(30)
  assert.equal(env.engine.status().peers.find((p) => p.nodeId === identityD.nodeId)?.path, 'relay', 'sibling peer D fell back to relay')
  assert.equal(env.engine.status().peers.find((p) => p.nodeId === identityC.nodeId)?.path, 'lan')

  const portB = env.socketB.address().port
  const portC = socketC.address().port
  const rttBBefore = env.peerOf().directRttMs
  assert.ok(typeof rttBBefore === 'number' && rttBBefore > 0, 'target peer B has a measured RTT before NIC change')
  const pingsBBefore = env.sniffA.pings.filter((p) => p.port === portB).length
  const pingsCBefore = env.sniffA.pings.filter((p) => p.port === portC).length
  const packetsDBefore = sinkD.packets.length
  env.logs.length = 0

  // Mutate NICs WITHOUT advancing addressWatch, so announcePeer is first to detect selfLanChanged.
  includeVpn = true
  env.gateway.send({
    type: 'punch-coordinate',
    peerNodeId: env.identityB.nodeId,
    publicKeyHex: env.identityB.publicKeyHex,
    lanEndpoints: [endpointOf(env.socketB)],
    reflexiveEndpoint: '203.0.113.10:4200',
  })
  await waitFor(
    () => env.logs.some((l) => l.includes(`beginPunch(${env.identityB.nodeId}) candidates=2 `)),
    'announcePeer processed target peer B',
  )
  await waitFor(() => sinkD.packets.length > packetsDBefore, 'relay sibling D received new HELLO after re-anchor')
  await sleep(30)

  assert.equal(
    env.logs.some((l) => l.includes(`re-anchored ${env.identityB.nodeId}`)),
    false,
    'target direct peer B must not be re-anchored',
  )
  assert.equal(
    env.logs.some((l) => l.includes(`re-anchored ${identityC.nodeId}`)),
    false,
    'healthy direct sibling C must not be re-anchored',
  )
  assert.ok(
    env.logs.some((l) => l.includes(`re-anchored ${identityD.nodeId}`) && l.includes('local network changed')),
    'relay sibling D must be re-anchored on local network change',
  )
  assert.equal(env.peerOf().path, 'lan', 'target peer B remains direct LAN')
  assert.equal(env.peerOf().directRttMs, rttBBefore, 'target peer B RTT preserved')
  assert.equal(
    env.engine.status().peers.find((p) => p.nodeId === identityC.nodeId)?.path,
    'lan',
    'healthy sibling C remains direct LAN',
  )
  assert.equal(
    env.sniffA.pings.filter((p) => p.port === portB).length,
    pingsBBefore + 1,
    'target peer B receives exactly one immediate encrypted PING',
  )
  assert.equal(
    env.sniffA.pings.filter((p) => p.port === portC).length,
    pingsCBefore + 1,
    'healthy sibling C receives exactly one immediate encrypted PING (no redundant probe)',
  )

  // A subsequent punch-coordinate for sibling C in the same epoch must not re-anchor or emit another probe.
  env.logs.length = 0
  const pingsCAfterFirst = env.sniffA.pings.filter((p) => p.port === portC).length
  env.gateway.send({
    type: 'punch-coordinate',
    peerNodeId: identityC.nodeId,
    publicKeyHex: identityC.publicKeyHex,
    lanEndpoints: [endpointOf(socketC)],
    reflexiveEndpoint: null,
  })
  await waitFor(
    () => env.logs.some((l) => l.includes(`beginPunch(${identityC.nodeId}) candidates=1 `)),
    'follow-up coordinate for sibling C processed',
  )
  await sleep(30)
  assert.equal(env.logs.some((l) => l.includes('re-anchored')), false, 'no re-anchor on follow-up coordinate for sibling C')
  assert.equal(
    env.sniffA.pings.filter((p) => p.port === portC).length,
    pingsCAfterFirst,
    'sibling C already advanced reanchoredAtSelfLanEpoch so no duplicate probe PING is sent',
  )
})

test('local NIC change still re-anchors stale direct peer past keepAliveMs and active-endpoint removal immediately', async (t) => {
  let currentLanIp = '192.0.2.10'
  const readNets = () => ({
    lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }],
    en0: [{ address: currentLanIp, netmask: '255.255.255.0', family: 'IPv4', mac: '00:11:22:33:44:55', internal: false, cidr: `${currentLanIp}/24` }],
  })
  const env = await buildRttPair(t, {
    cap: 0,
    welcomeExtra: { continuityId: CONTINUITY_ID },
    engineOptions: {
      networkInterfaces: readNets,
      punch: {
        keepAliveMs: KEEPALIVE_MS,
        keepAliveLostFrames: 5,
        reprobeInitialDelaysMs: [5_000, 15_000],
        reprobeIntervalMs: 800,
        fastConfirmDelayMs: 0,
      },
    },
  })
  await env.waitReady()
  await env.sample(40)
  assert.equal(env.peerOf().path, 'lan')

  // Drop traffic from B and drain any in-flight loopback datagrams before advancing past keepAliveMs.
  env.gateB.dropAll = true
  await sleep(30)
  env.clock.advance(KEEPALIVE_MS + 100)
  assert.equal(env.logs.some((l) => l.includes('direct lost')), false, 'session still direct before keepAliveLostFrames elapses')

  env.logs.length = 0
  currentLanIp = '192.0.2.20'
  env.gateway.send({
    type: 'punch-coordinate',
    peerNodeId: env.identityB.nodeId,
    publicKeyHex: env.identityB.publicKeyHex,
    lanEndpoints: [endpointOf(env.socketB)],
    reflexiveEndpoint: null,
  })
  await waitFor(
    () => env.logs.some((l) => l.includes(`re-anchored ${env.identityB.nodeId}`) && l.includes('local network changed')),
    'stale direct peer re-anchors immediately on local NIC change',
  )
  await waitFor(
    () => env.logs.some((l) => l.includes(`beginPunch(${env.identityB.nodeId}) candidates=1 `)),
    'beginPunch triggered after re-anchor',
  )
  assert.equal(env.peerOf().path, 'relay')
  assert.equal(env.peerOf().directRttMs, null)

  // Re-establish healthy direct session, then verify that removing the active remote endpoint
  // concurrently with a local NIC change still re-anchors immediately with reason "endpoints changed".
  env.gateB.dropAll = false
  env.mgrB.beginPunch({ peerNodeId: env.identityA.nodeId, peerPublicKeyHex: env.identityA.publicKeyHex, lanEndpoints: [] })
  env.clock.advance(250)
  await waitFor(() => env.peerOf().path === 'lan', 'direct LAN re-established')
  await env.sample(40)
  env.logs.length = 0
  currentLanIp = '192.0.2.30'
  env.gateway.send({
    type: 'punch-coordinate',
    peerNodeId: env.identityB.nodeId,
    publicKeyHex: env.identityB.publicKeyHex,
    lanEndpoints: ['127.0.0.1:1'],
    reflexiveEndpoint: null,
  })
  await waitFor(
    () => env.logs.some((l) => l.includes(`re-anchored ${env.identityB.nodeId}`) && l.includes('endpoints changed')),
    'active endpoint removal re-anchors even when local NIC also changed',
  )
  assert.equal(env.peerOf().path, 'relay')
})

test('addressWatch NIC change consumes selfLanReanchorEpoch so later unrelated relay-hold cooldown is not wiped and zero-candidate siblings do not punch', async (t) => {
  let includeSecondNic = false
  const readNets = () => ({
    lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }],
    en0: [{ address: '192.0.2.10', netmask: '255.255.255.0', family: 'IPv4', mac: '00:11:22:33:44:55', internal: false, cidr: '192.0.2.10/24' }],
    ...(includeSecondNic
      ? {
          en1: [{ address: '172.17.0.1', netmask: '255.255.0.0', family: 'IPv4', mac: '02:42:ac:11:00:01', internal: false, cidr: '172.17.0.1/16' }],
        }
      : {}),
  })
  const env = await buildRttPair(t, {
    cap: 300,
    welcomeExtra: { continuityId: CONTINUITY_ID },
    engineOptions: {
      networkInterfaces: readNets,
      punch: {
        keepAliveMs: KEEPALIVE_MS,
        keepAliveLostFrames: 5,
        punchWindowMs: 400,
        reprobeInitialDelaysMs: [60_000, 120_000],
        reprobeIntervalMs: 60_000,
        fastConfirmDelayMs: 0,
      },
    },
  })
  await env.waitReady()
  await env.sample(40)
  await env.sample(40)
  assert.equal(env.peerOf().path, 'lan')

  // Add a zero-candidate sibling peer E (no LAN or reflexive candidates).
  const identityE = generatePeerIdentity()
  env.gateway.send({
    type: 'peer-joined',
    nodeId: identityE.nodeId,
    publicKeyHex: identityE.publicKeyHex,
    name: 'peer-E-zero-candidates',
    lanEndpoints: [],
    reflexiveEndpoint: null,
  })
  await waitFor(
    () => env.engine.status().peers.some((p) => p.nodeId === identityE.nodeId),
    'zero-candidate sibling E registered',
  )
  env.clock.advance(450)
  await sleep(20)
  const zeroCandBefore = env.engine.status().punchCounters.zeroCandidatePunches

  // addressWatch detects local NIC change -> probes B once and advances reanchoredAtSelfLanEpoch
  // for all eligible peers without triggering a bogus zero-candidates punch on E.
  const pingsBeforeWatch = env.sniffA.pings.length
  includeSecondNic = true
  env.clock.advance(500)
  assert.equal(env.sniffA.pings.length, pingsBeforeWatch + 1, 'addressWatch probes direct peer B once')
  env.clock.advance(450)
  await sleep(20)
  assert.equal(
    env.engine.status().punchCounters.zeroCandidatePunches,
    zeroCandBefore,
    'zero-candidate sibling must not emit bogus zero-candidates punch fallback on NIC change',
  )

  // Later unrelated UDP outage: 2 missed keepalive pings demote B to relay and arm 30s relay hold.
  env.gateB.dropAll = true
  env.clock.advanceUntil(() => env.peerOf().path === 'relay', KEEPALIVE_MS * 4, 250)
  assert.equal(env.peerOf().path, 'relay', 'B demoted to relay with 30s cooldown')
  const demotedAt = env.clock.now()

  // Restore UDP and deliver an endpoint-unchanged punch-coordinate while relay hold is active.
  env.gateB.dropAll = false
  env.logs.length = 0
  env.gateway.send({
    type: 'punch-coordinate',
    peerNodeId: env.identityB.nodeId,
    publicKeyHex: env.identityB.publicKeyHex,
    lanEndpoints: [endpointOf(env.socketB)],
    reflexiveEndpoint: null,
  })
  await waitFor(
    () => env.logs.some((l) => l.includes(`beginPunch(${env.identityB.nodeId}) candidates=1 `)),
    'endpoint-unchanged punch-coordinate processed during relay hold',
  )
  await sleep(20)
  assert.equal(
    env.logs.some((l) => l.includes(`re-anchored ${env.identityB.nodeId}`)),
    false,
    'stale selfLanReanchorEpoch must not re-anchor peer B and wipe relay-hold cooldown',
  )

  // Good RTT samples inside the 30s hold window must NOT promote B early.
  await env.sample(40)
  await env.sample(40)
  assert.ok(env.clock.now() - demotedAt < 30_000, 'still inside 30s relay-hold cooldown')
  assert.equal(env.peerOf().path, 'relay', 'relay-hold cooldown remained intact after punch-coordinate')

  // Advance through the 30s hold using keepalive samples so the direct UDP session stays alive,
  // verifying B stays in relay throughout the hold and promotes back to LAN once it expires.
  while (env.clock.now() < demotedAt + 30_000) {
    assert.equal(env.peerOf().path, 'relay', 'B stays in relay while hold cooldown is active')
    await env.sample(40)
  }
  await env.sample(40)
  await env.sample(40)
  assert.equal(env.peerOf().path, 'lan', 'B promotes back to direct LAN after relay hold expires')
})

test('makePingSniffer + makeGate: send-time dropAll isolates delayed outage PINGs without sleep draining', async (t) => {
  const clock = manualClock()
  const deliveryDelayMs = 40
  const pendingTimers = new Set()
  const schedule = (fn, delayMs) => {
    const timer = setTimeout(() => {
      pendingTimers.delete(timer)
      fn()
    }, delayMs)
    pendingTimers.add(timer)
  }
  const makeDelayedSocket = (localPort, getPeerSocket, getDelayMs) => {
    const sock = new EventEmitter()
    let closed = false
    sock.address = () => ({ address: '127.0.0.1', port: localPort, family: 'IPv4' })
    sock.bind = (_opts, cb) => { if (typeof cb === 'function') cb() }
    sock.unref = () => sock
    sock.ref = () => sock
    sock.close = (cb) => {
      if (closed) return
      closed = true
      if (typeof cb === 'function') cb()
      sock.emit('close')
    }
    sock.send = (buf, offset, length, port, host, cb) => {
      if (typeof length === 'string') {
        cb = port; host = length; port = offset; offset = 0; length = buf.length
      }
      const packet = Buffer.from(buf.slice(offset, offset + length))
      if (typeof cb === 'function') cb()
      const peer = getPeerSocket()
      if (!closed && peer && port === peer.address().port) {
        schedule(() => {
          if (!closed) peer.emit('message', packet, { address: '127.0.0.1', port: localPort })
        }, getDelayMs())
      }
    }
    return sock
  }

  let rawSockA = null
  let rawSockB = null
  let aToBDelayMs = 0
  rawSockA = makeDelayedSocket(41001, () => rawSockB, () => aToBDelayMs)
  rawSockB = makeDelayedSocket(41002, () => rawSockA, () => 0)

  const gateB = makeGate(rawSockB)
  gateB.dropFirstPing = false
  gateB.pongDelayMs = PONG_DELAY_MS
  const portB = rawSockB.address().port
  const sniffA = makePingSniffer(rawSockA, clock, {
    shouldDropSend: (_buf, _offset, _length, port) => gateB.dropAll && port === portB,
  })

  const identityA = generatePeerIdentity()
  const identityB = generatePeerIdentity()
  const rttSamples = []
  const mgrA = new PeerPunchManager({
    networkId: NET_ID,
    identity: identityA,
    socket: sniffA,
    socket6: null,
    clock,
    keepAliveMs: KEEPALIVE_MS,
    keepAliveLostFrames: 5,
    punchWindowMs: 1000,
    fastConfirmDelayMs: 0,
    enableIpv6: false,
    onRttSample: (_peerId, rttMs) => { rttSamples.push(rttMs) },
  })
  const mgrB = new PeerPunchManager({
    networkId: NET_ID,
    identity: identityB,
    socket: gateB,
    socket6: null,
    clock,
    keepAliveMs: KEEPALIVE_MS,
    keepAliveLostFrames: 5,
    punchWindowMs: 1000,
    fastConfirmDelayMs: 0,
    enableIpv6: false,
  })
  await mgrA.ready()
  await mgrB.ready()
  t.after(() => {
    for (const timer of pendingTimers) clearTimeout(timer)
    pendingTimers.clear()
    mgrA.close()
    mgrB.close()
  })

  mgrB.beginPunch({ peerNodeId: identityA.nodeId, peerPublicKeyHex: identityA.publicKeyHex, lanEndpoints: [] })
  mgrA.beginPunch({
    peerNodeId: identityB.nodeId,
    peerPublicKeyHex: identityB.publicKeyHex,
    lanEndpoints: [`127.0.0.1:${portB}`],
  })
  await waitFor(
    () => mgrA.peerState(identityB.nodeId)?.state === 'direct' && mgrB.peerState(identityA.nodeId)?.state === 'direct',
    'direct handshake completed on delayed socket pair',
  )

  const sampleOnce = async (rtt) => {
    const beforePingAt = sniffA.lastPingAt
    const beforeSamples = rttSamples.length
    gateB.onPing = () => {
      const delta = sniffA.lastPingAt + rtt - clock.now()
      if (delta > 0) clock.advance(delta)
    }
    try {
      clock.advanceUntil(() => sniffA.lastPingAt !== beforePingAt, KEEPALIVE_MS * 2)
      assert.ok(sniffA.lastPingAt !== beforePingAt, 'keepalive ping emitted')
      await waitFor(() => rttSamples.length === beforeSamples + 1, 'A recorded PONG RTT sample', 500)
    } finally {
      gateB.onPing = null
    }
  }

  await sampleOnce(40)
  await sampleOnce(40)
  assert.deepEqual(rttSamples, [40, 40])

  // Enable 40ms A->B delivery delay (> old sleep(20)), trigger outage, emit outage PINGs,
  // and immediately restore dropAll=false without any sleep draining.
  aToBDelayMs = deliveryDelayMs
  gateB.dropAll = true
  const pingsBeforeOutage = sniffA.pings.length
  clock.advance(KEEPALIVE_MS * 2)
  assert.ok(sniffA.pings.length >= pingsBeforeOutage + 2, 'A emitted outage PINGs while dropAll=true')
  const rxAgeBeforeRestore = mgrA.peerState(identityB.nodeId)?.recentRxAgeMs
  assert.ok(rxAgeBeforeRestore >= KEEPALIVE_MS * 2, `expected aged lastSeen during outage, got ${rxAgeBeforeRestore}`)

  gateB.dropAll = false
  await sleep(deliveryDelayMs + 25)

  assert.deepEqual(
    rttSamples,
    [40, 40],
    'outage PINGs must be isolated at send time so delayed delivery cannot emit bogus 0ms RTT samples after recovery',
  )
  assert.equal(
    mgrA.peerState(identityB.nodeId)?.recentRxAgeMs,
    rxAgeBeforeRestore,
    'outage PINGs must not refresh lastSeen after dropAll=false',
  )

  // Post-recovery PINGs still deliver cleanly across the 40ms delayed transport.
  await sampleOnce(40)
  assert.deepEqual(rttSamples, [40, 40, 40])
  assert.equal(mgrA.peerState(identityB.nodeId)?.recentRxAgeMs, 0)
})

test('symmetric NAT direct session auto-recovers after primary NIC / public-IP change without manual reprobe', async (t) => {
  const routes = new Map()
  const makeVirtualSocket = (localIp, localPort, onOutbound) => {
    const sock = new EventEmitter()
    let closed = false
    sock.address = () => ({ address: localIp, port: localPort, family: 'IPv4' })
    sock.bind = (_opts, cb) => { if (typeof cb === 'function') cb() }
    sock.setRecvBufferSize = () => {}
    sock.setSendBufferSize = () => {}
    sock.close = (cb) => {
      if (closed) return
      closed = true
      if (typeof cb === 'function') cb()
      sock.emit('close')
    }
    sock.send = (buf, port, host, cb) => {
      if (closed) {
        if (typeof cb === 'function') cb(new Error('socket closed'))
        return
      }
      onOutbound(Buffer.from(buf), host, port)
      if (typeof cb === 'function') cb(null)
    }
    return sock
  }
  const deliver = (srcIp, srcPort, dstIp, dstPort, buf) => {
    const handler = routes.get(`${dstIp}:${dstPort}`)
    if (handler) handler(Buffer.from(buf), { address: srcIp, port: srcPort })
  }

  // Cone NAT for A whose external public IP switches on primary NIC change.
  let coneExtIp = '198.51.100.10'
  const coneExtPort = 40000
  const coneAllowed = new Map() // extIp -> Set<remote>
  const getAllowed = (ip) => {
    let set = coneAllowed.get(ip)
    if (!set) {
      set = new Set()
      coneAllowed.set(ip, set)
    }
    return set
  }
  const sockA = makeVirtualSocket('10.0.0.10', 40000, (buf, dstIp, dstPort) => {
    const activeExtIp = coneExtIp
    getAllowed(activeExtIp).add(`${dstIp}:${dstPort}`)
    queueMicrotask(() => deliver(activeExtIp, coneExtPort, dstIp, dstPort, buf))
  })
  const registerConeRoute = (extIp) => {
    routes.set(`${extIp}:${coneExtPort}`, (buf, rinfo) => {
      if (coneExtIp !== extIp) return
      if (!getAllowed(extIp).has(`${rinfo.address}:${rinfo.port}`)) return
      sockA.emit('message', buf, rinfo)
    })
  }
  registerConeRoute('198.51.100.10')
  registerConeRoute('203.0.113.20')

  // Symmetric NAT for B: primary STUN port 42000, stride +3 -> 42003 for A's old IP, 42006 for A's new IP.
  const symExtIp = '192.0.2.50'
  const symStunPrimary = `${symExtIp}:42000`
  let nextSymPort = 42000
  const symDstToPort = new Map()
  const sockB = makeVirtualSocket('10.1.0.20', 42000, (buf, dstIp, dstPort) => {
    const dstKey = `${dstIp}:${dstPort}`
    let mappedPort = symDstToPort.get(dstKey)
    if (mappedPort === undefined) {
      nextSymPort += 3
      mappedPort = nextSymPort
      symDstToPort.set(dstKey, mappedPort)
      routes.set(`${symExtIp}:${mappedPort}`, (inBuf, rinfo) => {
        if (`${rinfo.address}:${rinfo.port}` !== dstKey) return
        sockB.emit('message', inBuf, rinfo)
      })
    }
    queueMicrotask(() => deliver(symExtIp, mappedPort, dstIp, dstPort, buf))
  })

  const clock = manualClock()
  const gateway = await startFakeWsGateway({ challenge: true })
  const identityB = generatePeerIdentity()
  const mgrB = new PeerPunchManager({
    networkId: NET_ID,
    identity: identityB,
    socket: sockB,
    socket6: null,
    clock,
    keepAliveMs: KEEPALIVE_MS,
    keepAliveLostFrames: 3,
    punchIntervalMs: 100,
    punchRounds: 6,
    punchWindowMs: 1000,
    reprobeInitialDelaysMs: [3_000, 8_000],
    reprobeIntervalMs: 25_000,
    fastConfirmDelayMs: 0,
  })
  await mgrB.ready()

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-sym-nic-switch-'))
  const cleanup = createCleanupStack(t)
  cleanup.rmTempDir(home)
  const stateFile = path.join(home, 'zen-remote-state.json')
  const identityA = ensurePeerIdentity(stateFile)
  writePeerNetwork(stateFile, {
    gatewayWsUrl: `ws://127.0.0.1:${gateway.port}`,
    gatewayHttpOrigin: `http://127.0.0.1:${gateway.port}`,
    networkId: NET_ID,
    joinedAt: 1,
  })

  let currentLocalIp = '10.0.0.10'
  const readNets = () => ({
    lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }],
    en0: [{ address: currentLocalIp, netmask: '255.255.255.0', family: 'IPv4', mac: '00:11:22:33:44:55', internal: false, cidr: `${currentLocalIp}/24` }],
  })

  gateway.welcome = authorizedWelcome({
    continuityId: CONTINUITY_ID,
    peerDirectMaxRttMs: 0,
    peers: [{
      nodeId: identityB.nodeId,
      publicKeyHex: identityB.publicKeyHex,
      name: 'sym-B',
      lanEndpoints: [],
      reflexiveEndpoint: symStunPrimary,
      natType: 'symmetric',
      portDelta: 3,
      connSeq: 1,
      continuityId: 'sym-b-rt',
    }],
  })

  const logs = []
  const engine = createPeerEngine({
    stateFile,
    identity: identityA,
    relayPool: fakePool(),
    relayHandler: () => undefined,
    relaySecret: () => 'test',
    serverName: () => 'cone-A',
    clock,
    networkInterfaces: readNets,
    udpSocket: sockA,
    udpProbe: null,
    directMaxRttMs: () => 0,
    punch: {
      enableIpv6: false,
      keepAliveMs: KEEPALIVE_MS,
      keepAliveLostFrames: 3,
      punchIntervalMs: 100,
      punchRounds: 6,
      punchWindowMs: 1000,
      reprobeInitialDelaysMs: [3_000, 8_000],
      reprobeIntervalMs: 25_000,
      fastConfirmDelayMs: 0,
    },
    log: (line) => logs.push(line),
  })
  cleanup.add(async () => {
    engine.stop()
    mgrB.close()
    await gateway.close()
  })

  engine.resumeFromState()
  await waitFor(() => engine.status().gatewayState === 'authorized', 'A authorized')

  // Local NAT becomes 'cone' -> triggers predicted spray for symmetric B, while B punches A's initial cone endpoint.
  mgrB.beginPunch({
    peerNodeId: identityA.nodeId,
    peerPublicKeyHex: identityA.publicKeyHex,
    lanEndpoints: [],
    reflexiveEndpoint: `198.51.100.10:${coneExtPort}`,
    localNatType: 'symmetric',
    peerNatType: 'cone',
  })
  gateway.send({ type: 'nat-updated', natType: 'cone' })
  await waitFor(
    () => engine.status().peers.find((p) => p.nodeId === identityB.nodeId)?.path === 'p2p',
    'initial cone-to-symmetric direct P2P established',
  )
  assert.equal(symDstToPort.get(`198.51.100.10:${coneExtPort}`), 42003, 'initial symmetric mapping allocated port 42003')

  // Primary NIC / public IP switch on A (198.51.100.10 -> 203.0.113.20) within keepAliveMs of last RX.
  // B's own STUN reflexive endpoint and portDelta remain unchanged, while B begins punching A's new IP
  // (allocating a new symmetric mapping port 42006).
  currentLocalIp = '10.0.0.99'
  coneExtIp = '203.0.113.20'
  logs.length = 0

  gateway.send({
    type: 'punch-coordinate',
    peerNodeId: identityB.nodeId,
    publicKeyHex: identityB.publicKeyHex,
    lanEndpoints: [],
    reflexiveEndpoint: symStunPrimary,
    natType: 'symmetric',
    portDelta: 3,
  })
  await waitFor(
    () => logs.some((l) => l.includes(`beginPunch(${identityB.nodeId}) candidates=1 `)),
    'A processed punch-coordinate while preserving direct session',
  )
  assert.equal(
    logs.some((l) => l.includes(`re-anchored ${identityB.nodeId}`)),
    false,
    'healthy direct session initially preserved on NIC switch',
  )

  // Advance clock until the dead old symmetric mapping (42003) triggers onDirectLost on A.
  clock.advanceUntil(
    () => logs.some((l) => l.includes(`direct lost ${identityB.nodeId}`)),
    KEEPALIVE_MS * 4,
    250,
  )
  assert.ok(logs.some((l) => l.includes(`direct lost ${identityB.nodeId}`)), 'A detected direct lost on dead old symmetric port')

  // B punches A's new public IP (allocating symmetric port 42006). A's onDirectLost must have rebuilt
  // predictedTargets from member natType/portDelta and automatically recover direct P2P on 42006
  // without any manual reprobePunch() or natType change.
  mgrB.dropPeer(identityA.nodeId)
  mgrB.beginPunch({
    peerNodeId: identityA.nodeId,
    peerPublicKeyHex: identityA.publicKeyHex,
    lanEndpoints: [],
    reflexiveEndpoint: `203.0.113.20:${coneExtPort}`,
    localNatType: 'symmetric',
    peerNatType: 'cone',
  })
  await waitFor(async () => {
    clock.advance(100)
    await sleep(5)
    return mgrB.peerState(identityA.nodeId)?.state === 'direct'
  }, 'symmetric B re-established direct UDP on new mapping port 42006')
  assert.equal(symDstToPort.get(`203.0.113.20:${coneExtPort}`), 42006, 'B allocated new symmetric port 42006 for A new IP')
  assert.ok(
    logs.some((l) => l.includes(`direct ready ${identityB.nodeId} via p2p ${symExtIp}:42006`)),
    'A automatically recovered direct P2P on B new predicted symmetric port 42006',
  )

  // Advance past relay hold incrementally while yielding microtasks so virtual UDP keepalives
  // keep the recovered direct session alive without triggering a spurious second directLost.
  const recoveredAt = clock.now()
  while (clock.now() < recoveredAt + 35_000) {
    clock.advance(1_000)
    await sleep(5)
  }
  await waitFor(async () => {
    clock.advance(1_000)
    await sleep(5)
    return engine.status().peers.find((p) => p.nodeId === identityB.nodeId)?.path === 'p2p'
  }, 'A automatically promoted back to p2p after NIC switch without manual reprobe')
  assert.equal(
    engine.status().punchCounters.directLost,
    1,
    'original recovered session survived the 30s relay hold without a spurious second directLost',
  )
})

test('symmetric NAT ordinary ~30s UDP outage (no NIC change) preserves learned mapping and auto-recovers without manual reprobe', async (t) => {
  const routes = new Map()
  let dropUdp = false
  const makeVirtualSocket = (localIp, localPort, onOutbound) => {
    const sock = new EventEmitter()
    let closed = false
    sock.address = () => ({ address: localIp, port: localPort, family: 'IPv4' })
    sock.bind = (_opts, cb) => { if (typeof cb === 'function') cb() }
    sock.setRecvBufferSize = () => {}
    sock.setSendBufferSize = () => {}
    sock.close = (cb) => {
      if (closed) return
      closed = true
      if (typeof cb === 'function') cb()
      sock.emit('close')
    }
    sock.send = (buf, port, host, cb) => {
      if (closed) {
        if (typeof cb === 'function') cb(new Error('socket closed'))
        return
      }
      onOutbound(Buffer.from(buf), host, port)
      if (typeof cb === 'function') cb(null)
    }
    return sock
  }
  const deliver = (srcIp, srcPort, dstIp, dstPort, buf) => {
    if (dropUdp) return
    const handler = routes.get(`${dstIp}:${dstPort}`)
    if (handler) handler(Buffer.from(buf), { address: srcIp, port: srcPort })
  }

  const coneExtIp = '198.51.100.10'
  const coneExtPort = 40000
  const coneAllowed = new Set()
  const sockA = makeVirtualSocket('10.0.0.10', 40000, (buf, dstIp, dstPort) => {
    if (!dropUdp) coneAllowed.add(`${dstIp}:${dstPort}`)
    queueMicrotask(() => deliver(coneExtIp, coneExtPort, dstIp, dstPort, buf))
  })
  routes.set(`${coneExtIp}:${coneExtPort}`, (buf, rinfo) => {
    if (!coneAllowed.has(`${rinfo.address}:${rinfo.port}`)) return
    sockA.emit('message', buf, rinfo)
  })

  const symExtIp = '192.0.2.50'
  const symStunPrimary = `${symExtIp}:42000`
  let nextSymPort = 42000
  const symDstToPort = new Map()
  const sockB = makeVirtualSocket('10.1.0.20', 42000, (buf, dstIp, dstPort) => {
    const dstKey = `${dstIp}:${dstPort}`
    let mappedPort = symDstToPort.get(dstKey)
    if (mappedPort === undefined) {
      nextSymPort += 3
      mappedPort = nextSymPort
      symDstToPort.set(dstKey, mappedPort)
      routes.set(`${symExtIp}:${mappedPort}`, (inBuf, rinfo) => {
        if (`${rinfo.address}:${rinfo.port}` !== dstKey) return
        sockB.emit('message', inBuf, rinfo)
      })
    }
    queueMicrotask(() => deliver(symExtIp, mappedPort, dstIp, dstPort, buf))
  })

  const clock = manualClock()
  const gateway = await startFakeWsGateway({ challenge: true })
  const identityB = generatePeerIdentity()
  const mgrB = new PeerPunchManager({
    networkId: NET_ID,
    identity: identityB,
    socket: sockB,
    socket6: null,
    clock,
    keepAliveMs: KEEPALIVE_MS,
    keepAliveLostFrames: 3,
    punchIntervalMs: 100,
    punchRounds: 6,
    punchWindowMs: 1000,
    reprobeInitialDelaysMs: [3_000, 8_000],
    reprobeIntervalMs: 25_000,
    fastConfirmDelayMs: 0,
  })
  await mgrB.ready()

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-sym-outage-'))
  const cleanup = createCleanupStack(t)
  cleanup.rmTempDir(home)
  const stateFile = path.join(home, 'zen-remote-state.json')
  const identityA = ensurePeerIdentity(stateFile)
  writePeerNetwork(stateFile, {
    gatewayWsUrl: `ws://127.0.0.1:${gateway.port}`,
    gatewayHttpOrigin: `http://127.0.0.1:${gateway.port}`,
    networkId: NET_ID,
    joinedAt: 1,
  })

  const readNets = () => ({
    lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }],
    en0: [{ address: '10.0.0.10', netmask: '255.255.255.0', family: 'IPv4', mac: '00:11:22:33:44:55', internal: false, cidr: '10.0.0.10/24' }],
  })

  gateway.welcome = authorizedWelcome({
    continuityId: CONTINUITY_ID,
    peerDirectMaxRttMs: 0,
    peers: [{
      nodeId: identityB.nodeId,
      publicKeyHex: identityB.publicKeyHex,
      name: 'sym-B',
      lanEndpoints: [],
      reflexiveEndpoint: symStunPrimary,
      natType: 'symmetric',
      portDelta: 3,
      connSeq: 1,
      continuityId: 'sym-b-rt',
    }],
  })

  const logs = []
  const engine = createPeerEngine({
    stateFile,
    identity: identityA,
    relayPool: fakePool(),
    relayHandler: () => undefined,
    relaySecret: () => 'test',
    serverName: () => 'cone-A',
    clock,
    networkInterfaces: readNets,
    udpSocket: sockA,
    udpProbe: null,
    directMaxRttMs: () => 0,
    punch: {
      enableIpv6: false,
      keepAliveMs: KEEPALIVE_MS,
      keepAliveLostFrames: 3,
      punchIntervalMs: 100,
      punchRounds: 6,
      punchWindowMs: 1000,
      reprobeInitialDelaysMs: [3_000, 8_000],
      reprobeIntervalMs: 25_000,
      fastConfirmDelayMs: 0,
    },
    log: (line) => logs.push(line),
  })
  cleanup.add(async () => {
    engine.stop()
    mgrB.close()
    await gateway.close()
  })

  engine.resumeFromState()
  await waitFor(() => engine.status().gatewayState === 'authorized', 'A authorized')

  mgrB.beginPunch({
    peerNodeId: identityA.nodeId,
    peerPublicKeyHex: identityA.publicKeyHex,
    lanEndpoints: [],
    reflexiveEndpoint: `${coneExtIp}:${coneExtPort}`,
    localNatType: 'symmetric',
    peerNatType: 'cone',
  })
  gateway.send({ type: 'nat-updated', natType: 'cone' })
  await waitFor(
    () => engine.status().peers.find((p) => p.nodeId === identityB.nodeId)?.path === 'p2p',
    'initial cone-to-symmetric direct P2P established',
  )
  assert.equal(symDstToPort.get(`${coneExtIp}:${coneExtPort}`), 42003)

  // Ordinary ~30s UDP outage with NO NIC change: exhausts initial rebuild window and both quick reprobes.
  logs.length = 0
  dropUdp = true
  for (let elapsed = 0; elapsed < 30_000; elapsed += 1_000) {
    clock.advance(1_000)
    await sleep(2)
  }
  assert.ok(logs.some((l) => l.includes(`direct lost ${identityB.nodeId}`)), 'A detected direct lost during 30s UDP outage')
  assert.equal(engine.status().peers.find((p) => p.nodeId === identityB.nodeId)?.path, 'relay')

  // Restore UDP without manual reprobePunch() or any gateway announcement.
  // Preserved learned symmetric port 42003 in candidates lets steady-state reprobe recover automatically.
  dropUdp = false
  await waitFor(async () => {
    clock.advance(1_000)
    await sleep(5)
    return logs.some((l) => l.includes(`direct ready ${identityB.nodeId} via p2p ${symExtIp}:42003`))
  }, 'A automatically recovered direct P2P on preserved learned port 42003 after 30s outage')

  const recoveredAt = clock.now()
  while (clock.now() < recoveredAt + 35_000) {
    clock.advance(1_000)
    await sleep(5)
  }
  await waitFor(async () => {
    clock.advance(1_000)
    await sleep(5)
    return engine.status().peers.find((p) => p.nodeId === identityB.nodeId)?.path === 'p2p'
  }, 'A promoted back to p2p after ordinary 30s UDP outage')
  assert.equal(engine.status().punchCounters.directLost, 1)
})

test('symmetric NAT NIC switch recovers automatically via bounded quick reprobe when first 1000ms rebuild window is dropped', async (t) => {
  const routes = new Map()
  let dropUdp = false
  const makeVirtualSocket = (localIp, localPort, onOutbound) => {
    const sock = new EventEmitter()
    let closed = false
    sock.address = () => ({ address: localIp, port: localPort, family: 'IPv4' })
    sock.bind = (_opts, cb) => { if (typeof cb === 'function') cb() }
    sock.setRecvBufferSize = () => {}
    sock.setSendBufferSize = () => {}
    sock.close = (cb) => {
      if (closed) return
      closed = true
      if (typeof cb === 'function') cb()
      sock.emit('close')
    }
    sock.send = (buf, port, host, cb) => {
      if (closed) {
        if (typeof cb === 'function') cb(new Error('socket closed'))
        return
      }
      onOutbound(Buffer.from(buf), host, port)
      if (typeof cb === 'function') cb(null)
    }
    return sock
  }
  const deliver = (srcIp, srcPort, dstIp, dstPort, buf) => {
    if (dropUdp) return
    const handler = routes.get(`${dstIp}:${dstPort}`)
    if (handler) handler(Buffer.from(buf), { address: srcIp, port: srcPort })
  }

  let coneExtIp = '198.51.100.10'
  const coneExtPort = 40000
  const coneAllowed = new Map()
  const getAllowed = (ip) => {
    let set = coneAllowed.get(ip)
    if (!set) {
      set = new Set()
      coneAllowed.set(ip, set)
    }
    return set
  }
  const sockA = makeVirtualSocket('10.0.0.10', 40000, (buf, dstIp, dstPort) => {
    const activeExtIp = coneExtIp
    if (!dropUdp) getAllowed(activeExtIp).add(`${dstIp}:${dstPort}`)
    queueMicrotask(() => deliver(activeExtIp, coneExtPort, dstIp, dstPort, buf))
  })
  const registerConeRoute = (extIp) => {
    routes.set(`${extIp}:${coneExtPort}`, (buf, rinfo) => {
      if (coneExtIp !== extIp) return
      if (!getAllowed(extIp).has(`${rinfo.address}:${rinfo.port}`)) return
      sockA.emit('message', buf, rinfo)
    })
  }
  registerConeRoute('198.51.100.10')
  registerConeRoute('203.0.113.20')

  const symExtIp = '192.0.2.50'
  const symStunPrimary = `${symExtIp}:42000`
  let nextSymPort = 42000
  const symDstToPort = new Map()
  const sockB = makeVirtualSocket('10.1.0.20', 42000, (buf, dstIp, dstPort) => {
    const dstKey = `${dstIp}:${dstPort}`
    let mappedPort = symDstToPort.get(dstKey)
    if (mappedPort === undefined) {
      nextSymPort += 3
      mappedPort = nextSymPort
      symDstToPort.set(dstKey, mappedPort)
      routes.set(`${symExtIp}:${mappedPort}`, (inBuf, rinfo) => {
        if (`${rinfo.address}:${rinfo.port}` !== dstKey) return
        sockB.emit('message', inBuf, rinfo)
      })
    }
    queueMicrotask(() => deliver(symExtIp, mappedPort, dstIp, dstPort, buf))
  })

  const clock = manualClock()
  const gateway = await startFakeWsGateway({ challenge: true })
  const identityB = generatePeerIdentity()
  const mgrB = new PeerPunchManager({
    networkId: NET_ID,
    identity: identityB,
    socket: sockB,
    socket6: null,
    clock,
    keepAliveMs: KEEPALIVE_MS,
    keepAliveLostFrames: 3,
    punchIntervalMs: 100,
    punchRounds: 6,
    punchWindowMs: 1000,
    reprobeInitialDelaysMs: [3_000, 8_000],
    reprobeIntervalMs: 25_000,
    fastConfirmDelayMs: 0,
  })
  await mgrB.ready()

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-sym-first-win-drop-'))
  const cleanup = createCleanupStack(t)
  cleanup.rmTempDir(home)
  const stateFile = path.join(home, 'zen-remote-state.json')
  const identityA = ensurePeerIdentity(stateFile)
  writePeerNetwork(stateFile, {
    gatewayWsUrl: `ws://127.0.0.1:${gateway.port}`,
    gatewayHttpOrigin: `http://127.0.0.1:${gateway.port}`,
    networkId: NET_ID,
    joinedAt: 1,
  })

  let currentLocalIp = '10.0.0.10'
  const readNets = () => ({
    lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }],
    en0: [{ address: currentLocalIp, netmask: '255.255.255.0', family: 'IPv4', mac: '00:11:22:33:44:55', internal: false, cidr: `${currentLocalIp}/24` }],
  })

  gateway.welcome = authorizedWelcome({
    continuityId: CONTINUITY_ID,
    peerDirectMaxRttMs: 0,
    peers: [{
      nodeId: identityB.nodeId,
      publicKeyHex: identityB.publicKeyHex,
      name: 'sym-B',
      lanEndpoints: [],
      reflexiveEndpoint: symStunPrimary,
      natType: 'symmetric',
      portDelta: 3,
      connSeq: 1,
      continuityId: 'sym-b-rt',
    }],
  })

  const logs = []
  const engine = createPeerEngine({
    stateFile,
    identity: identityA,
    relayPool: fakePool(),
    relayHandler: () => undefined,
    relaySecret: () => 'test',
    serverName: () => 'cone-A',
    clock,
    networkInterfaces: readNets,
    udpSocket: sockA,
    udpProbe: null,
    directMaxRttMs: () => 0,
    punch: {
      enableIpv6: false,
      keepAliveMs: KEEPALIVE_MS,
      keepAliveLostFrames: 3,
      punchIntervalMs: 100,
      punchRounds: 6,
      punchWindowMs: 1000,
      reprobeInitialDelaysMs: [3_000, 8_000],
      reprobeIntervalMs: 25_000,
      fastConfirmDelayMs: 0,
    },
    log: (line) => logs.push(line),
  })
  cleanup.add(async () => {
    engine.stop()
    mgrB.close()
    await gateway.close()
  })

  engine.resumeFromState()
  await waitFor(() => engine.status().gatewayState === 'authorized', 'A authorized')

  mgrB.beginPunch({
    peerNodeId: identityA.nodeId,
    peerPublicKeyHex: identityA.publicKeyHex,
    lanEndpoints: [],
    reflexiveEndpoint: `198.51.100.10:${coneExtPort}`,
    localNatType: 'symmetric',
    peerNatType: 'cone',
  })
  gateway.send({ type: 'nat-updated', natType: 'cone' })
  await waitFor(
    () => engine.status().peers.find((p) => p.nodeId === identityB.nodeId)?.path === 'p2p',
    'initial cone-to-symmetric direct P2P established',
  )

  // Primary NIC / public IP switch on A while preserving healthy direct initially.
  currentLocalIp = '10.0.0.99'
  coneExtIp = '203.0.113.20'
  logs.length = 0
  gateway.send({
    type: 'punch-coordinate',
    peerNodeId: identityB.nodeId,
    publicKeyHex: identityB.publicKeyHex,
    lanEndpoints: [],
    reflexiveEndpoint: symStunPrimary,
    natType: 'symmetric',
    portDelta: 3,
  })
  await waitFor(
    () => logs.some((l) => l.includes(`beginPunch(${identityB.nodeId}) candidates=1 `)),
    'A processed punch-coordinate while preserving direct session',
  )

  // Drop UDP throughout onDirectLost AND the entire first 1000ms rebuild window.
  dropUdp = true
  clock.advanceUntil(
    () => logs.some((l) => l.includes(`direct lost ${identityB.nodeId}`)),
    KEEPALIVE_MS * 4,
    250,
  )
  assert.ok(logs.some((l) => l.includes(`direct lost ${identityB.nodeId}`)), 'A detected direct lost')
  for (let elapsed = 0; elapsed < 1_200; elapsed += 200) {
    clock.advance(200)
    await sleep(2)
  }
  assert.equal(
    logs.some((l) => l.includes(`direct ready ${identityB.nodeId}`)),
    false,
    'first 1000ms rebuild window failed while UDP was dropped',
  )

  // Restore UDP after the first window expired; B now starts punching A's new IP (allocating 42006).
  // Bounded predicted-target quick reprobe on A must recover 42006 automatically without manual reprobePunch().
  dropUdp = false
  mgrB.dropPeer(identityA.nodeId)
  mgrB.beginPunch({
    peerNodeId: identityA.nodeId,
    peerPublicKeyHex: identityA.publicKeyHex,
    lanEndpoints: [],
    reflexiveEndpoint: `203.0.113.20:${coneExtPort}`,
    localNatType: 'symmetric',
    peerNatType: 'cone',
  })
  await waitFor(async () => {
    clock.advance(250)
    await sleep(5)
    return logs.some((l) => l.includes(`direct ready ${identityB.nodeId} via p2p ${symExtIp}:42006`))
  }, 'A automatically recovered predicted port 42006 on bounded quick reprobe after first window dropped')
  assert.equal(symDstToPort.get(`203.0.113.20:${coneExtPort}`), 42006)

  const recoveredAt = clock.now()
  while (clock.now() < recoveredAt + 35_000) {
    clock.advance(1_000)
    await sleep(5)
  }
  await waitFor(async () => {
    clock.advance(1_000)
    await sleep(5)
    return engine.status().peers.find((p) => p.nodeId === identityB.nodeId)?.path === 'p2p'
  }, 'A promoted back to p2p after bounded quick reprobe recovery')
  assert.equal(engine.status().punchCounters.directLost, 1)
})

test('preserved direct session reclassifies lan vs p2p path mode and ARQ profile on cross-subnet NIC and endpoint migration', async (t) => {
  const routes = new Map()
  const makeVirtualSocket = (localIp, localPort, onOutbound) => {
    const sock = new EventEmitter()
    let closed = false
    sock.address = () => ({ address: localIp, port: localPort, family: 'IPv4' })
    sock.bind = (_opts, cb) => { if (typeof cb === 'function') cb() }
    sock.setRecvBufferSize = () => {}
    sock.setSendBufferSize = () => {}
    sock.close = (cb) => {
      if (closed) return
      closed = true
      if (typeof cb === 'function') cb()
      sock.emit('close')
    }
    sock.send = (buf, port, host, cb) => {
      if (closed) {
        if (typeof cb === 'function') cb(new Error('socket closed'))
        return
      }
      onOutbound(Buffer.from(buf), host, port)
      if (typeof cb === 'function') cb(null)
    }
    return sock
  }

  let currentLocalIp = '192.168.1.10'
  let peerSourceIp = '192.168.1.20'
  let peerSourcePort = 50000
  const clock = manualClock()

  const sockA = makeVirtualSocket('192.168.1.10', 45000, (buf, dstIp, dstPort) => {
    const handler = routes.get(`${dstIp}:${dstPort}`)
    if (handler) queueMicrotask(() => handler(Buffer.from(buf), { address: currentLocalIp, port: 45000 }))
  })
  const sockB = makeVirtualSocket('192.168.1.20', 50000, (buf) => {
    const header = decodeFrameHeader(buf)
    const srcIp = peerSourceIp
    const srcPort = peerSourcePort
    if (header && header.frameType === PeerFrameType.PONG) {
      clock.setTimeout(() => sockA.emit('message', Buffer.from(buf), { address: srcIp, port: srcPort }), 40)
      return
    }
    queueMicrotask(() => sockA.emit('message', Buffer.from(buf), { address: srcIp, port: srcPort }))
  })
  routes.set('192.168.1.20:50000', (buf, rinfo) => sockB.emit('message', buf, rinfo))
  routes.set('10.42.0.20:50001', (buf, rinfo) => sockB.emit('message', buf, rinfo))

  const profileUpdates = []
  const origSetProfile = PeerMux.prototype.setPeerTransportProfile
  PeerMux.prototype.setPeerTransportProfile = function spySetProfile(nodeId, profile) {
    profileUpdates.push({ nodeId, profile: { ...profile } })
    return origSetProfile.call(this, nodeId, profile)
  }
  t.after(() => {
    PeerMux.prototype.setPeerTransportProfile = origSetProfile
  })

  const gateway = await startFakeWsGateway({ challenge: true })
  const identityB = generatePeerIdentity()
  const mgrB = new PeerPunchManager({
    networkId: NET_ID,
    identity: identityB,
    socket: sockB,
    socket6: null,
    clock,
    keepAliveMs: KEEPALIVE_MS,
    keepAliveLostFrames: 3,
    fastConfirmDelayMs: 0,
  })
  await mgrB.ready()

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-reclassify-'))
  const cleanup = createCleanupStack(t)
  cleanup.rmTempDir(home)
  const stateFile = path.join(home, 'zen-remote-state.json')
  const identityA = ensurePeerIdentity(stateFile)
  writePeerNetwork(stateFile, {
    gatewayWsUrl: `ws://127.0.0.1:${gateway.port}`,
    gatewayHttpOrigin: `http://127.0.0.1:${gateway.port}`,
    networkId: NET_ID,
    joinedAt: 1,
  })

  const readNets = () => ({
    lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }],
    en0: [{ address: currentLocalIp, netmask: '255.255.255.0', family: 'IPv4', mac: '00:11:22:33:44:55', internal: false, cidr: `${currentLocalIp}/24` }],
  })

  gateway.welcome = authorizedWelcome({
    continuityId: CONTINUITY_ID,
    peerDirectMaxRttMs: 0,
    peers: [{
      nodeId: identityB.nodeId,
      publicKeyHex: identityB.publicKeyHex,
      name: 'peer-B',
      lanEndpoints: ['192.168.1.20:50000'],
      reflexiveEndpoint: null,
      connSeq: 1,
      continuityId: 'peer-b-rt',
    }],
  })

  const logs = []
  const engine = createPeerEngine({
    stateFile,
    identity: identityA,
    relayPool: fakePool(),
    relayHandler: () => undefined,
    relaySecret: () => 'test',
    serverName: () => 'node-A',
    clock,
    networkInterfaces: readNets,
    udpSocket: sockA,
    udpProbe: null,
    directMaxRttMs: () => 0,
    punch: {
      enableIpv6: false,
      keepAliveMs: KEEPALIVE_MS,
      keepAliveLostFrames: 3,
      fastConfirmDelayMs: 0,
    },
    log: (line) => logs.push(line),
  })
  cleanup.add(async () => {
    engine.stop()
    mgrB.close()
    await gateway.close()
  })

  mgrB.beginPunch({
    peerNodeId: identityA.nodeId,
    peerPublicKeyHex: identityA.publicKeyHex,
    lanEndpoints: [],
  })
  engine.resumeFromState()
  await waitFor(
    () => engine.status().peers.find((p) => p.nodeId === identityB.nodeId)?.path === 'lan',
    'initial same-subnet direct LAN established',
  )
  // Trigger a keepalive PING->PONG once both sides are direct to record RTT = 40ms.
  await waitFor(() => mgrB.peerState(identityA.nodeId)?.state === 'direct', 'B also reached direct')
  clock.advance(KEEPALIVE_MS)
  await sleep(10)
  clock.advance(40)
  await waitFor(
    () => engine.status().peers.find((p) => p.nodeId === identityB.nodeId)?.directRttMs === 40,
    'initial RTT sample of 40ms recorded',
  )
  const lastLanProfile = profileUpdates.filter((u) => u.nodeId === identityB.nodeId).at(-1)?.profile
  assert.equal(lastLanProfile?.windowSize, 512)
  assert.equal(lastLanProfile?.pacing, false)
  assert.equal(lastLanProfile?.rtoMs, 120)

  // Migrate local NIC from 192.168.1.10 to cross-subnet 10.42.0.10 while UDP remains reachable to 192.168.1.20:50000.
  logs.length = 0
  profileUpdates.length = 0
  currentLocalIp = '10.42.0.10'
  clock.advance(500)
  await sleep(10)

  assert.equal(logs.some((l) => l.includes('re-anchored')), false, 'session preserved without re-anchoring')
  assert.equal(logs.some((l) => l.includes('direct lost')), false, 'session preserved without direct lost')
  assert.equal(
    engine.status().peers.find((p) => p.nodeId === identityB.nodeId)?.path,
    'p2p',
    'cross-subnet NIC migration reclassifies direct path from lan to p2p',
  )
  assert.equal(
    engine.status().peers.find((p) => p.nodeId === identityB.nodeId)?.directRttMs,
    40,
    'RTT preserved across reclassification',
  )
  const p2pProfile = profileUpdates.filter((u) => u.nodeId === identityB.nodeId).at(-1)?.profile
  assert.deepEqual(p2pProfile, {
    windowSize: DEFAULT_PEER_TUNING.p2pWindowMax,
    initialWindowSize: DEFAULT_PEER_TUNING.p2pWindowInitial,
    minWindowSize: DEFAULT_PEER_TUNING.p2pWindowMin,
    rtoMs: 130,
    rtoMaxMs: 1000,
    pacing: true,
    reliableTransport: false,
  })

  // Reverse migration via authenticated UDP frame arriving from same-subnet 10.42.0.20:50001.
  profileUpdates.length = 0
  peerSourceIp = '10.42.0.20'
  peerSourcePort = 50001
  mgrB.probeDirectPeer(identityA.nodeId)
  await waitFor(
    () => engine.status().peers.find((p) => p.nodeId === identityB.nodeId)?.path === 'lan',
    'authenticated frame from same-subnet endpoint reclassifies direct path back to lan',
  )
  assert.equal(
    engine.status().peers.find((p) => p.nodeId === identityB.nodeId)?.directRttMs,
    40,
    'RTT preserved across reverse reclassification',
  )
  const backToLanProfile = profileUpdates.filter((u) => u.nodeId === identityB.nodeId).at(-1)?.profile
  assert.deepEqual(backToLanProfile, {
    windowSize: DEFAULT_PEER_TUNING.lanWindowMax,
    rtoMs: 120,
    rtoMaxMs: 1000,
    pacing: false,
    reliableTransport: false,
  })
})

test('zero-candidate eligible peers retain passive inbound HELLO admission across addressWatch and sibling announcePeer NIC changes without zero-candidates fallbacks', async (t) => {
  let nicEpoch = 0
  const readNets = () => ({
    lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }],
    en0: [{ address: `192.0.2.${10 + nicEpoch}`, netmask: '255.255.255.0', family: 'IPv4', mac: '00:11:22:33:44:55', internal: false, cidr: `192.0.2.${10 + nicEpoch}/24` }],
  })
  const env = await buildRttPair(t, {
    cap: 0,
    welcomeExtra: { continuityId: CONTINUITY_ID },
    engineOptions: {
      networkInterfaces: readNets,
      punch: {
        keepAliveMs: KEEPALIVE_MS,
        keepAliveLostFrames: 5,
        punchWindowMs: 400,
        reprobeInitialDelaysMs: [60_000, 120_000],
        reprobeIntervalMs: 60_000,
        fastConfirmDelayMs: 0,
      },
    },
  })
  await env.waitReady()
  await env.sample(40)
  assert.equal(env.peerOf().path, 'lan')

  const makeRemotePeer = async (name) => {
    const id = generatePeerIdentity()
    const rawSock = await new Promise((resolve, reject) => {
      const s = dgram.createSocket('udp4')
      s.once('error', reject)
      s.bind(0, '127.0.0.1', () => resolve(s))
    })
    t.after(() => { try { rawSock.close() } catch {} })
    const gate = makeGate(rawSock)
    gate.pongDelayMs = 0
    gate.dropFirstPing = false
    const mgr = new PeerPunchManager({
      networkId: NET_ID,
      identity: id,
      socket: gate,
      socket6: null,
      clock: env.clock,
      keepAliveMs: KEEPALIVE_MS,
      keepAliveLostFrames: 5,
      punchIntervalMs: 100,
      punchRounds: 6,
      punchWindowMs: 1000,
      reprobeInitialDelaysMs: [60_000, 120_000],
      reprobeIntervalMs: 60_000,
      fastConfirmDelayMs: 0,
    })
    await mgr.ready()
    t.after(() => {
      mgr.close()
    })
    env.gateway.send({
      type: 'peer-joined',
      nodeId: id.nodeId,
      publicKeyHex: id.publicKeyHex,
      name,
      lanEndpoints: [],
      reflexiveEndpoint: null,
    })
    await waitFor(
      () => env.engine.status().peers.some((p) => p.nodeId === id.nodeId),
      `${name} registered`,
    )
    return { id, gate, mgr }
  }

  // E1: already-idle zero-candidate peer.
  const peerE1 = await makeRemotePeer('zero-idle-E1')
  // E2: zero-candidate peer that becomes direct via inbound HELLO, then goes stale past keepAliveMs.
  const peerE2 = await makeRemotePeer('zero-stale-direct-E2')
  env.clock.advance(450)
  await sleep(20)

  peerE2.mgr.beginPunch({
    peerNodeId: env.identityA.nodeId,
    peerPublicKeyHex: env.identityA.publicKeyHex,
    lanEndpoints: [endpointOf(env.socketA)],
    reflexiveEndpoint: null,
  })
  await waitFor(async () => {
    env.clock.advance(100)
    await sleep(10)
    return env.engine.status().peers.find((p) => p.nodeId === peerE2.id.nodeId)?.path === 'lan'
  }, 'E2 established direct UDP via inbound HELLO')

  // Make E2 stale (past keepAliveMs, before keepAliveLostFrames) while keeping B healthy.
  // Drain any in-flight loopback handshake packets before advancing the virtual clock so
  // late delivery cannot stamp E2's lastSeen at the post-advance timestamp.
  peerE2.gate.dropAll = true
  await sleep(30)
  const e2SilencedAt = env.clock.now()
  await env.sample(40)
  const e2SilentMs = env.clock.now() - e2SilencedAt
  if (e2SilentMs <= KEEPALIVE_MS) {
    env.clock.advance(KEEPALIVE_MS + 100 - e2SilentMs)
  }
  assert.equal(env.peerOf().path, 'lan', 'B remains healthy direct')
  assert.equal(
    env.engine.status().peers.find((p) => p.nodeId === peerE2.id.nodeId)?.path,
    'lan',
    'E2 still direct (stale) before NIC change',
  )

  // Path 1: addressWatch detects local NIC change -> tears down stale direct E2 to passive idle,
  // keeps already-idle E1 admitted, and must NOT increment zeroCandidatePunches.
  const zeroCandBeforeWatch = env.engine.status().punchCounters.zeroCandidatePunches
  nicEpoch += 1
  env.clock.advance(500)
  env.clock.advance(450)
  await sleep(20)
  assert.equal(
    env.engine.status().punchCounters.zeroCandidatePunches,
    zeroCandBeforeWatch,
    'addressWatch NIC change must not emit zero-candidates punch fallback for E1 or E2',
  )
  assert.equal(
    env.engine.status().peers.find((p) => p.nodeId === peerE2.id.nodeId)?.path,
    'relay',
    'stale direct E2 torn down to relay on addressWatch NIC change',
  )

  // Both E1 and E2 must still accept valid signed inbound HELLO and establish direct UDP!
  peerE1.mgr.beginPunch({
    peerNodeId: env.identityA.nodeId,
    peerPublicKeyHex: env.identityA.publicKeyHex,
    lanEndpoints: [endpointOf(env.socketA)],
    reflexiveEndpoint: null,
  })
  await waitFor(async () => {
    env.clock.advance(100)
    await sleep(10)
    return env.engine.status().peers.find((p) => p.nodeId === peerE1.id.nodeId)?.path === 'lan'
  }, 'already-idle zero-candidate E1 established direct UDP via inbound HELLO after addressWatch NIC change')

  peerE2.gate.dropAll = false
  peerE2.mgr.dropPeer(env.identityA.nodeId)
  peerE2.mgr.beginPunch({
    peerNodeId: env.identityA.nodeId,
    peerPublicKeyHex: env.identityA.publicKeyHex,
    lanEndpoints: [endpointOf(env.socketA)],
    reflexiveEndpoint: null,
  })
  await waitFor(async () => {
    env.clock.advance(100)
    await sleep(10)
    return env.engine.status().peers.find((p) => p.nodeId === peerE2.id.nodeId)?.path === 'lan'
  }, 'stale-direct zero-candidate E2 re-established direct UDP via inbound HELLO after addressWatch NIC change')

  // Path 2: sibling announcePeer detects local NIC change -> zero-candidate sibling E3 must neither
  // increment zeroCandidatePunches nor lose passive inbound HELLO admission.
  const peerE3 = await makeRemotePeer('zero-sibling-E3')
  env.clock.advance(450)
  await sleep(20)
  const zeroCandBeforeSibling = env.engine.status().punchCounters.zeroCandidatePunches

  nicEpoch += 1
  env.gateway.send({
    type: 'punch-coordinate',
    peerNodeId: env.identityB.nodeId,
    publicKeyHex: env.identityB.publicKeyHex,
    lanEndpoints: [endpointOf(env.socketB)],
    reflexiveEndpoint: null,
  })
  await waitFor(
    () => env.logs.some((l) => l.includes(`re-anchored ${peerE3.id.nodeId}`) && l.includes('local network changed')),
    'sibling announcePeer reconciled zero-candidate E3 for local NIC change',
  )
  env.clock.advance(450)
  await sleep(20)
  assert.equal(
    env.engine.status().punchCounters.zeroCandidatePunches,
    zeroCandBeforeSibling,
    'sibling announcePeer NIC change must not emit zero-candidates punch fallback for E3',
  )

  peerE3.mgr.beginPunch({
    peerNodeId: env.identityA.nodeId,
    peerPublicKeyHex: env.identityA.publicKeyHex,
    lanEndpoints: [endpointOf(env.socketA)],
    reflexiveEndpoint: null,
  })
  await waitFor(async () => {
    env.clock.advance(100)
    await sleep(10)
    return env.engine.status().peers.find((p) => p.nodeId === peerE3.id.nodeId)?.path === 'lan'
  }, 'zero-candidate sibling E3 established direct UDP via inbound HELLO after sibling announcePeer NIC change')
})

test('virtual NIC churn (docker0, veth*, awdl0) keeps selfLanIpSignature stable without lan-endpoints-update, STUN cancel/re-probe, or peer re-anchor', async (t) => {
  const cleanup = createCleanupStack(t)
  const gateway = await startFakeWsGateway({ challenge: true })
  cleanup.add(() => gateway.close())
  const listener = await startProbeListener()
  cleanup.add(() => listener.close())
  const peerSock = await openUdp()
  cleanup.add(async () => {
    const closing = waitClose(peerSock)
    peerSock.close()
    await closing
  })

  const peerHellos = []
  peerSock.on('message', (msg) => {
    if (msg.length > 0) peerHellos.push(msg)
  })

  const peer = generatePeerIdentity()
  const peerEndpoint = endpointOf(peerSock)
  let virtualPhase = 0
  let includeTailscale = false
  const readNets = () => ({
    lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }],
    en0: [{ address: '192.0.2.10', netmask: '255.255.255.0', family: 'IPv4', mac: '00:11:22:33:44:55', internal: false, cidr: '192.0.2.10/24' }],
    ...(virtualPhase === 1
      ? {
          docker0: [{ address: '172.17.0.1', netmask: '255.255.0.0', family: 'IPv4', mac: '02:42:ac:11:00:01', internal: false, cidr: '172.17.0.1/16' }],
          veth1a2b3c: [{ address: '172.18.0.2', netmask: '255.255.0.0', family: 'IPv4', mac: '02:42:ac:12:00:02', internal: false, cidr: '172.18.0.2/16' }],
          awdl0: [{ address: '172.20.0.5', netmask: '255.255.0.0', family: 'IPv4', mac: '02:42:ac:14:00:05', internal: false, cidr: '172.20.0.5/16' }],
        }
      : {}),
    ...(virtualPhase === 2
      ? {
          docker0: [{ address: '172.17.0.1', netmask: '255.255.0.0', family: 'IPv4', mac: '02:42:ac:11:00:01', internal: false, cidr: '172.17.0.1/16' }],
          veth9f8e7d: [{ address: '172.19.0.9', netmask: '255.255.0.0', family: 'IPv4', mac: '02:42:ac:13:00:09', internal: false, cidr: '172.19.0.9/16' }],
        }
      : {}),
    ...(includeTailscale
      ? {
          tailscale0: [{ address: '100.64.5.9', netmask: '255.192.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: '100.64.5.9/10' }],
        }
      : {}),
  })

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-vnic-churn-'))
  cleanup.rmTempDir(dir)
  const stateFile = path.join(dir, 'state.json')
  const identity = ensurePeerIdentity(stateFile)
  const injectedSock = await openUdp()
  const port = injectedSock.address().port
  const clock = manualClock(1000)
  const logs = []

  gateway.welcome = authorizedWelcome({
    continuityId: CONTINUITY_ID,
    stun: { primaryPort: listener.port, altPort: null },
    peers: [
      {
        nodeId: peer.nodeId,
        publicKeyHex: peer.publicKeyHex,
        name: 'inactive-peer',
        lanEndpoints: [peerEndpoint],
        reflexiveEndpoint: null,
        connSeq: 1,
      },
    ],
  })

  const engine = createPeerEngine({
    stateFile,
    identity,
    relayPool: fakePool(),
    relayHandler: () => undefined,
    relaySecret: () => 'secret',
    serverName: () => 'vnic-churn-node',
    udpSocket: injectedSock,
    networkInterfaces: readNets,
    clock,
    pathReportMs: 60_000,
    log: (line) => logs.push(line),
    punch: {
      enableIpv6: false,
      punchRounds: 1,
      punchWindowMs: 400,
      reprobeInitialDelaysMs: [60_000, 120_000],
      reprobeIntervalMs: 60_000,
    },
  })
  cleanup.add(() => engine.stop())

  const joined = await engine.joinNetwork(`zr-net+insecure://127.0.0.1:${gateway.port}/${NET_ID}#join-key`)
  assert.equal(joined.ok, true)
  await waitFor(() => engine.status().gatewayState === 'authorized', 'authorized')
  await waitFor(() => listener.packets.length >= 1, 'initial STUN probe in flight')
  await waitFor(() => peerHellos.length >= 1, 'initial punch HELLO sent')

  // Let initial punch window expire so peer is inactive (relay) while the initial STUN probe is STILL in flight.
  clock.advance(450)
  await waitFor(() => engine.status().peers[0]?.path === 'relay', 'peer transitioned to relay')
  const initialStunNonce = listener.packets[0].parsed.nonce
  const stunCountBeforeChurn = listener.packets.length
  const hellosBeforeChurn = peerHellos.length
  logs.length = 0

  // Phase 1: add docker0, veth*, awdl0
  virtualPhase = 1
  clock.advance(500)
  await sleep(25)

  // Phase 2: swap veth* and remove awdl0
  virtualPhase = 2
  clock.advance(500)
  await sleep(25)

  // Phase 3: remove all virtual NICs
  virtualPhase = 0
  clock.advance(500)
  await sleep(25)

  assert.equal(
    gateway.clientMessages.filter((m) => m.type === 'lan-endpoints-update').length,
    0,
    'virtual NIC add/remove must not send lan-endpoints-update',
  )
  assert.equal(
    listener.packets.length,
    stunCountBeforeChurn,
    'virtual NIC add/remove must not trigger forced STUN re-probe',
  )
  assert.equal(
    peerHellos.length,
    hellosBeforeChurn,
    'virtual NIC add/remove must not re-punch inactive peer',
  )
  assert.equal(
    logs.some((line) => line.includes('re-anchored')),
    false,
    'virtual NIC add/remove must not trigger reconcilePeersForSelfLanChange',
  )

  // The original in-flight STUN probe was NOT cancelled by virtual NIC churn and still settles cleanly.
  listener.replyNonce(initialStunNonce)
  await waitFor(
    () => logs.some((line) => line.includes('STUN probe →')),
    'original in-flight STUN probe settled without being cancelled by virtual NIC churn',
  )

  // Adding a legitimate overlay VPN interface (tailscale0) DOES update lanEndpoints.
  includeTailscale = true
  clock.advance(500)
  await waitFor(
    () => gateway.clientMessages.some((m) => m.type === 'lan-endpoints-update'),
    'overlay VPN addition sends lan-endpoints-update',
  )
  const updates = gateway.clientMessages.filter((m) => m.type === 'lan-endpoints-update')
  assert.equal(updates.length, 1)
  assert.deepEqual(updates[0].lanEndpoints, [`192.0.2.10:${port}`, `100.64.5.9:${port}`])
})

test('telemetry overhaul: STUN backoff [15s,30s,60s,120s,300s], transition-only stun_probe_failed, reprobe silence, and peer metrics', async (t) => {
  const cleanup = createCleanupStack(t)
  const gateway = await startFakeWsGateway({ challenge: true })
  cleanup.add(() => gateway.close())

  // Silent STUN socket initially; switches to replying after backoff verification.
  let stunReplyEnabled = false
  const stunSock = dgram.createSocket('udp4')
  await new Promise((r) => stunSock.bind(0, '127.0.0.1', r))
  cleanup.add(() => { try { stunSock.close() } catch {} })
  let stunPacketsSeen = 0
  stunSock.on('message', (msg, rinfo) => {
    let parsed
    try { parsed = JSON.parse(msg.toString('utf8')) } catch { return }
    if (parsed.type !== 'stun-probe') return
    stunPacketsSeen += 1
    if (!stunReplyEnabled) return
    stunSock.send(Buffer.from(JSON.stringify({
      type: 'stun-reply',
      nonce: parsed.nonce,
      reflexiveIp: '203.0.113.88',
      reflexivePort: rinfo.port,
      serverPortRole: 'primary',
    })), rinfo.port, rinfo.address)
  })

  const silentPeer = generatePeerIdentity()
  gateway.welcome = authorizedWelcome({
    peers: [{
      nodeId: silentPeer.nodeId,
      publicKeyHex: silentPeer.publicKeyHex,
      name: 'silent-peer',
      lanEndpoints: ['203.0.113.99:55555'],
      reflexiveEndpoint: null,
      connSeq: 1,
    }],
  })

  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'zr-tele-overhaul-')), 'state.json')
  cleanup.rmTempDir(path.dirname(stateFile))
  const identity = ensurePeerIdentity(stateFile)
  const clock = manualClock(10_000)
  const errors = []
  const metrics = []
  const engine = createPeerEngine({
    stateFile,
    identity,
    relayPool: fakePool(),
    relayHandler: () => undefined,
    relaySecret: () => 'secret',
    serverName: () => 'overhaul-node',
    networkInterfaces: () => ({}),
    clock,
    pathReportMs: 5_000,
    stunProbeTimeoutMs: 50,
    udpProbe: { primaryPort: stunSock.address().port },
    onTelemetryError: (ev) => errors.push(ev),
    onTelemetryMetric: (ev) => metrics.push(ev),
  })
  cleanup.add(() => engine.stop())

  const joined = await engine.joinNetwork(`zr-net+insecure://127.0.0.1:${gateway.port}/${NET_ID}#join-key`)
  assert.equal(joined.ok, true)
  await waitFor(() => engine.status().gatewayState === 'authorized', 'authorized')

  // WS connected metric emitted once on welcome
  assert.deepEqual(
    metrics.filter((m) => m.metricKey === 'peer_ws'),
    [{ metricKey: 'peer_ws', dimension: 'connected' }],
  )

  // Initial STUN failure emits exactly 1 stun_probe_failed + 1 peer_stun:fail
  await waitFor(() => engine.status().punchCounters.stunFailures === 1, '1st STUN timeout')
  assert.equal(errors.filter((e) => e.errorCode === 'stun_probe_failed').length, 1)
  assert.deepEqual(
    metrics.filter((m) => m.metricKey === 'peer_stun'),
    [{ metricKey: 'peer_stun', dimension: 'fail' }],
  )

  // Initial punch expires at +1000ms -> emits 1 punch_hello_timeout + 1 peer_punch:fallback_relay.
  // Subsequent reprobes at +3s, +8s, +25s increment punchCounters.punchFallbacks but stay silent in telemetry!
  clock.advance(1_000)
  assert.equal(errors.filter((e) => e.errorCode === 'punch_hello_timeout').length, 1)
  assert.deepEqual(
    metrics.filter((m) => m.metricKey === 'peer_punch'),
    [{ metricKey: 'peer_punch', dimension: 'fallback_relay' }],
  )

  // Advance through 15s (2nd STUN fail), +30s (3rd STUN fail), and multiple punch reprobes
  for (let i = 0; i < 10; i += 1) {
    clock.advance(5_000)
    await sleep(70)
  }
  const stMid = engine.status()
  assert.ok(stMid.punchCounters.stunFailures >= 2, `expected backoff STUN probes, got ${stMid.punchCounters.stunFailures}`)
  assert.ok(stMid.punchCounters.stunFailures <= 3, `STUN backoff must cap retries over 50s (got ${stMid.punchCounters.stunFailures})`)
  assert.equal(errors.filter((e) => e.errorCode === 'stun_probe_failed').length, 1, 'consecutive STUN failures emit stun_probe_failed only once')
  assert.equal(metrics.filter((m) => m.metricKey === 'peer_stun' && m.dimension === 'fail').length, 1, 'consecutive STUN failures emit peer_stun:fail only once')
  assert.ok(stMid.punchCounters.punchFallbacks >= 3, 'reprobe fallbacks still move local diagnostic counters')
  assert.equal(errors.filter((e) => e.errorCode === 'punch_hello_timeout').length, 1, 'reprobe fallbacks do not re-emit punch_hello_timeout')
  assert.equal(metrics.filter((m) => m.metricKey === 'peer_punch').length, 1, 'reprobe fallbacks do not double-count peer_punch metric')

  // Enable STUN replies and trigger manual reprobePunch -> resets backoff and emits peer_stun:ok
  stunReplyEnabled = true
  engine.reprobePunch()
  await waitFor(
    () => metrics.some((m) => m.metricKey === 'peer_stun' && m.dimension === 'ok'),
    'STUN recovery emits peer_stun:ok',
  )
  const packetsAfterRecovery = stunPacketsSeen
  assert.ok(packetsAfterRecovery >= 2)

  // Routine 60s keep-fresh STUN probes stay silent when health stays 'ok' (no 1,440x/day inflation)
  clock.advance(65_000)
  await waitFor(() => stunPacketsSeen > packetsAfterRecovery, 'keep-fresh STUN probe ran')
  await sleep(30)
  assert.equal(
    metrics.filter((m) => m.metricKey === 'peer_stun' && m.dimension === 'ok').length,
    1,
    'steady-state keep-fresh STUN probes do not emit duplicate peer_stun:ok metrics',
  )

  // Manual reprobePunch while staying healthy ('ok') must NOT re-emit peer_stun:ok
  engine.reprobePunch()
  await sleep(60)
  assert.equal(
    metrics.filter((m) => m.metricKey === 'peer_stun' && m.dimension === 'ok').length,
    1,
    'manual reprobePunch while already ok must not duplicate peer_stun:ok',
  )

  // Manual reprobePunch repeatedly while failing must emit stun_probe_failed & peer_stun:fail only ONCE on transition
  stunReplyEnabled = false
  engine.reprobePunch()
  await waitFor(() => errors.filter((e) => e.errorCode === 'stun_probe_failed').length === 2, 'transition ok -> failing')
  const failErrsBeforeManual = errors.filter((e) => e.errorCode === 'stun_probe_failed').length
  const failMetricsBeforeManual = metrics.filter((m) => m.metricKey === 'peer_stun' && m.dimension === 'fail').length
  for (let i = 0; i < 3; i += 1) {
    engine.reprobePunch()
    await sleep(70)
  }
  assert.equal(
    errors.filter((e) => e.errorCode === 'stun_probe_failed').length,
    failErrsBeforeManual,
    'consecutive manual reprobePunch calls during outage must not duplicate stun_probe_failed',
  )
  assert.equal(
    metrics.filter((m) => m.metricKey === 'peer_stun' && m.dimension === 'fail').length,
    failMetricsBeforeManual,
    'consecutive manual reprobePunch calls during outage must not duplicate peer_stun:fail',
  )
})

test('telemetry overhaul: STUN keep-fresh path (known NAT, no pending peers) honors 120s/300s failure backoff, WS auth timeout emits handshake_failed, and clock-skew jitter never drops below 60s', async (t) => {
  const cleanup = createCleanupStack(t)

  // 1. Keep-fresh path with KNOWN NAT ('cone', dual-port STUN) and zero peers must back off to 120s/300s (not probe every 60s).
  const gateway = await startFakeWsGateway({ challenge: true })
  cleanup.add(() => gateway.close())
  gateway.welcome = authorizedWelcome({ peers: [] })

  let stunReplyEnabled = true
  const stunSockPrimary = dgram.createSocket('udp4')
  const stunSockAlt = dgram.createSocket('udp4')
  await new Promise((r) => stunSockPrimary.bind(0, '127.0.0.1', r))
  await new Promise((r) => stunSockAlt.bind(0, '127.0.0.1', r))
  cleanup.add(() => { try { stunSockPrimary.close() } catch {} })
  cleanup.add(() => { try { stunSockAlt.close() } catch {} })
  const probeTimes = []
  const clock = manualClock(0)
  const attachStunResponder = (sock, role) => {
    sock.on('message', (msg, rinfo) => {
      let parsed
      try { parsed = JSON.parse(msg.toString('utf8')) } catch { return }
      if (parsed.type !== 'stun-probe') return
      if (role === 'primary') probeTimes.push(clock.now())
      if (!stunReplyEnabled) return
      sock.send(Buffer.from(JSON.stringify({
        type: 'stun-reply',
        nonce: parsed.nonce,
        reflexiveIp: '203.0.113.88',
        reflexivePort: rinfo.port,
        serverPortRole: role,
      })), rinfo.port, rinfo.address)
    })
  }
  attachStunResponder(stunSockPrimary, 'primary')
  attachStunResponder(stunSockAlt, 'alt')

  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'zr-stun-kf-')), 'state.json')
  cleanup.rmTempDir(path.dirname(stateFile))
  const engine = createPeerEngine({
    stateFile,
    identity: ensurePeerIdentity(stateFile),
    relayPool: fakePool(),
    relayHandler: () => undefined,
    relaySecret: () => 'secret',
    serverName: () => 'kf-node',
    networkInterfaces: () => ({}),
    clock,
    pathReportMs: 15_000,
    stunProbeTimeoutMs: 50,
    udpProbe: { primaryPort: stunSockPrimary.address().port, altPort: stunSockAlt.address().port },
  })
  cleanup.add(() => engine.stop())
  await engine.joinNetwork(`zr-net+insecure://127.0.0.1:${gateway.port}/${NET_ID}#join-key`)
  await waitFor(() => engine.status().gatewayState === 'authorized' && engine.status().natType === 'cone', 'initial dual-port STUN classifies known NAT cone')
  await sleep(60)
  assert.equal(engine.status().natType, 'cone', 'must enter keep-fresh (non-urgent) path with known NAT')

  // Now break STUN and advance 480s in 15s ticks: keep-fresh path MUST back off to 120s/300s -> <= 5 failures in 480s (pre-fix was 8!).
  stunReplyEnabled = false
  for (let i = 0; i < 32; i += 1) {
    clock.advance(15_000)
    await sleep(65)
  }
  const failCount = engine.status().punchCounters.stunFailures
  assert.equal(engine.status().natType, 'cone', 'NAT stays known so every retry used keep-fresh branch')
  assert.ok(failCount >= 3 && failCount <= 5, `keep-fresh failure backoff must cap retries over 480s to <= 5 (got ${failCount})`)
  engine.stop()

  // 2. WS open + auth timeout (silent gateway never sends welcome) emits peer_ws:handshake_failed once.
  const silentWsSrv = await startFakeWsGateway({ challenge: false, onAuth: () => {} })
  // Override so server accepts WS upgrade and sends nothing at all.
  silentWsSrv.welcome = null
  cleanup.add(() => silentWsSrv.close())
  const wsStateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'zr-ws-authtimeout-')), 'state.json')
  cleanup.rmTempDir(path.dirname(wsStateFile))
  const wsClock = manualClock(0)
  const wsMetrics = []
  const wsEngine = createPeerEngine({
    stateFile: wsStateFile,
    identity: ensurePeerIdentity(wsStateFile),
    relayPool: fakePool(),
    relayHandler: () => undefined,
    relaySecret: () => 'secret',
    serverName: () => 'auth-timeout-node',
    networkInterfaces: () => ({}),
    clock: wsClock,
    udpProbe: null,
    wsAuthTimeoutMs: 5_000,
    wsReconnectBaseMs: 60_000,
    onTelemetryMetric: (ev) => wsMetrics.push(ev),
  })
  cleanup.add(() => wsEngine.stop())
  await wsEngine.joinNetwork(`zr-net+insecure://127.0.0.1:${silentWsSrv.port}/${NET_ID}#join-key`)
  await sleep(80)
  wsClock.advance(5_000)
  await waitFor(
    () => wsMetrics.some((m) => m.metricKey === 'peer_ws' && m.dimension === 'handshake_failed'),
    'auth timeout emits peer_ws:handshake_failed',
  )
  assert.deepEqual(wsMetrics, [{ metricKey: 'peer_ws', dimension: 'handshake_failed' }])
  wsEngine.stop()

  // 3. Real-runtime clock-skew backoff (no injected clock) must never jitter below 60_000ms even when Math.random() === 0.
  const skewFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'zr-skew-jitter-')), 'state.json')
  cleanup.rmTempDir(path.dirname(skewFile))
  const scheduledDelays = []
  let deniedSent = false
  const origSetTimeout = globalThis.setTimeout
  const origRandom = Math.random
  Math.random = () => 0
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (deniedSent && typeof ms === 'number' && ms >= 10_000) scheduledDelays.push(ms)
    return origSetTimeout(fn, ms, ...args)
  }
  const skewGw2 = await startFakeWsGateway({
    challenge: true,
    onAuth: () => {
      deniedSent = true
      skewGw2.welcome = { type: 'denied', reason: 'timestamp out of range' }
    },
  })
  cleanup.add(() => skewGw2.close())
  const skewEngine = createPeerEngine({
    stateFile: skewFile,
    identity: ensurePeerIdentity(skewFile),
    relayPool: fakePool(),
    relayHandler: () => undefined,
    relaySecret: () => 'secret',
    serverName: () => 'skew-jitter-node',
    networkInterfaces: () => ({}),
    udpProbe: null,
  })
  cleanup.add(() => {
    skewEngine.stop()
    globalThis.setTimeout = origSetTimeout
    Math.random = origRandom
  })
  await skewEngine.joinNetwork(`zr-net+insecure://127.0.0.1:${skewGw2.port}/${NET_ID}#join-key`)
  await waitFor(() => skewEngine.status().clockSkew === true && scheduledDelays.length >= 1, 'clock-skew reconnect scheduled')
  assert.ok(scheduledDelays[0] >= 60_000, `real-runtime clock-skew delay must be >= 60000ms, got ${scheduledDelays[0]}`)
})

test('telemetry overhaul: denied timestamp out of range sets clockSkew, emits ws_clock_skew once, backs off [60s,120s,300s,600s], and resets on welcome', async (t) => {
  const cleanup = createCleanupStack(t)
  let denyWithClockSkew = true
  let connections = 0
  const gateway = await startFakeWsGateway({
    challenge: true,
    onAuth: () => {
      connections += 1
      gateway.welcome = denyWithClockSkew
        ? { type: 'denied', reason: 'timestamp out of range' }
        : authorizedWelcome()
    },
  })
  cleanup.add(() => gateway.close())

  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'zr-clock-skew-')), 'state.json')
  cleanup.rmTempDir(path.dirname(stateFile))
  const identity = ensurePeerIdentity(stateFile)
  const clock = manualClock(1_000)
  const errors = []
  const metrics = []
  const engine = createPeerEngine({
    stateFile,
    identity,
    relayPool: fakePool(),
    relayHandler: () => undefined,
    relaySecret: () => 'secret',
    serverName: () => 'skew-node',
    networkInterfaces: () => ({}),
    clock,
    wsReconnectBaseMs: 1_000,
    wsReconnectMaxMs: 25_000,
    onTelemetryError: (ev) => errors.push(ev),
    onTelemetryMetric: (ev) => metrics.push(ev),
  })
  cleanup.add(() => engine.stop())

  const joined = await engine.joinNetwork(`zr-net+insecure://127.0.0.1:${gateway.port}/${NET_ID}#join-key`)
  assert.equal(joined.ok, true)

  // 1st denial -> clockSkew=true, ws_clock_skew emitted once, next retry scheduled at +60s (NOT +1s!)
  await waitFor(
    () =>
      connections === 1 &&
      engine.status().gatewayState === 'offline' &&
      clock.pendingTimes().some((at) => at >= clock.now() + 60_000),
    '1st clock-skew denial',
  )
  assert.equal(engine.status().clockSkew, true)
  assert.equal(engine.status().deniedReason, 'timestamp out of range')
  assert.deepEqual(errors, [{ subsystem: 'peer_ws', errorCode: 'ws_clock_skew' }])

  clock.advance(59_000)
  await sleep(30)
  assert.equal(connections, 1, 'must not reconnect before 60s clock-skew backoff')

  // +60s -> 2nd denial -> still only 1 ws_clock_skew error, next retry at +120s
  clock.advance(1_000)
  await waitFor(
    () =>
      connections === 2 &&
      engine.status().gatewayState === 'offline' &&
      clock.pendingTimes().some((at) => at >= clock.now() + 120_000),
    '2nd clock-skew denial',
  )
  assert.equal(errors.length, 1, 'ws_clock_skew emitted only on first streak occurrence')

  clock.advance(119_000)
  await sleep(30)
  assert.equal(connections, 2, 'must not reconnect before 120s second backoff step')

  // +120s -> 3rd denial -> next retry at +300s
  clock.advance(1_000)
  await waitFor(
    () =>
      connections === 3 &&
      engine.status().gatewayState === 'offline' &&
      clock.pendingTimes().some((at) => at >= clock.now() + 300_000),
    '3rd clock-skew denial',
  )
  clock.advance(299_000)
  await sleep(30)
  assert.equal(connections, 3, 'must not reconnect before 300s third backoff step')

  // Fix clock -> +300s connects and welcome clears clockSkew
  denyWithClockSkew = false
  clock.advance(1_000)
  await waitFor(() => engine.status().gatewayState === 'authorized', 'recovered after clock sync')
  assert.equal(engine.status().clockSkew, false)
  assert.equal(engine.status().deniedReason, null)
  assert.ok(metrics.some((m) => m.metricKey === 'peer_ws' && m.dimension === 'connected'))
})

test('telemetry overhaul: peer_ws handshake_failed and peer_punch direct_lan metrics emit accurately', async (t) => {
  const cleanup = createCleanupStack(t)

  // 1. Handshake failure against closed local port -> peer_ws:handshake_failed
  const closedSrv = http.createServer()
  await new Promise((r) => closedSrv.listen(0, '127.0.0.1', r))
  const deadPort = closedSrv.address().port
  await new Promise((r) => closedSrv.close(r))

  const stateFile1 = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'zr-ws-fail-')), 'state.json')
  cleanup.rmTempDir(path.dirname(stateFile1))
  const metrics1 = []
  const engine1 = createPeerEngine({
    stateFile: stateFile1,
    identity: ensurePeerIdentity(stateFile1),
    relayPool: fakePool(),
    relayHandler: () => undefined,
    relaySecret: () => 'secret',
    serverName: () => 'fail-node',
    networkInterfaces: () => ({}),
    udpProbe: null,
    wsReconnectBaseMs: 60_000,
    onTelemetryMetric: (ev) => metrics1.push(ev),
  })
  cleanup.add(() => engine1.stop())
  await engine1.joinNetwork(`zr-net+insecure://127.0.0.1:${deadPort}/${NET_ID}#join-key`)
  await waitFor(
    () => metrics1.some((m) => m.metricKey === 'peer_ws' && m.dimension === 'handshake_failed'),
    'peer_ws:handshake_failed emitted',
  )
  engine1.stop()

  // 2. Direct LAN punch completion -> peer_punch:direct_lan emitted once
  const gateway = await startFakeWsGateway({ challenge: true })
  cleanup.add(() => gateway.close())
  const stateFileA = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'zr-lan-a-')), 'state.json')
  const stateFileB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'zr-lan-b-')), 'state.json')
  cleanup.rmTempDir(path.dirname(stateFileA))
  cleanup.rmTempDir(path.dirname(stateFileB))
  const idA = ensurePeerIdentity(stateFileA)
  const idB = ensurePeerIdentity(stateFileB)
  const sockA = await openUdp()
  const sockB = await openUdp()
  cleanup.add(() => { try { sockA.close() } catch {} })
  cleanup.add(() => { try { sockB.close() } catch {} })

  const mgrB = new PeerPunchManager({
    networkId: NET_ID,
    identity: idB,
    socket: sockB,
    socket6: null,
    interfaces: () => ({}),
  })
  cleanup.add(() => mgrB.close())
  await mgrB.ready()
  mgrB.beginPunch({
    peerNodeId: idA.nodeId,
    peerPublicKeyHex: idA.publicKeyHex,
    lanEndpoints: [endpointOf(sockA)],
  })

  gateway.welcome = authorizedWelcome({
    peers: [{
      nodeId: idB.nodeId,
      publicKeyHex: idB.publicKeyHex,
      name: 'peer-b',
      lanEndpoints: [endpointOf(sockB)],
      reflexiveEndpoint: null,
      connSeq: 1,
    }],
  })
  const metricsA = []
  const engineA = createPeerEngine({
    stateFile: stateFileA,
    identity: idA,
    relayPool: fakePool(),
    relayHandler: () => undefined,
    relaySecret: () => 'secret',
    serverName: () => 'node-a',
    networkInterfaces: () => ({}),
    udpSocket: sockA,
    udpProbe: null,
    directMaxRttMs: () => 0,
    onTelemetryMetric: (ev) => metricsA.push(ev),
  })
  cleanup.add(() => engineA.stop())
  await engineA.joinNetwork(`zr-net+insecure://127.0.0.1:${gateway.port}/${NET_ID}#join-key`)
  await waitFor(
    () => metricsA.some((m) => m.metricKey === 'peer_punch' && m.dimension === 'direct_lan'),
    'peer_punch:direct_lan emitted',
  )
  assert.deepEqual(
    metricsA.filter((m) => m.metricKey === 'peer_punch'),
    [{ metricKey: 'peer_punch', dimension: 'direct_lan' }],
  )
})
