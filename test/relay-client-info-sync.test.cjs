'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createRelayInfoSync } = require('../lib/relay-client/info-sync.js')

function makeFakeClock() {
  let now = 1_000
  let nextId = 1
  const timers = new Map()
  return {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = nextId++
      timers.set(id, { fn, at: now + ms })
      return id
    },
    clearTimeout: (id) => {
      timers.delete(id)
    },
    random: () => 0,
    advance(ms) {
      now += ms
      for (const [id, entry] of [...timers.entries()]) {
        if (entry.at <= now) {
          timers.delete(id)
          entry.fn()
        }
      }
    },
    get activeTimerCount() {
      return timers.size
    },
  }
}

function makeHarness(fetchJsonWithTimeout, overrides = {}) {
  const clock = overrides.clock ?? makeFakeClock()
  let state = overrides.state ?? 'online'
  let stopped = false
  let connectInFlight = false
  let credentialsDigest = overrides.credentialsDigest ?? 'dig-1'
  let handshakeInfo = overrides.handshakeInfo ?? {
    relayProtocol: 1,
    serverId: 'srv-1',
    serverName: 'InitialServer',
    dshVersion: '0.4.0',
    fingerprints: {},
    deviceName: 'OldName',
    plugins: { alpha: { version: '1.0.0', digest: 'd1', routes: [] } },
    capabilities: ['models/catalog'],
    hostPlatform: 'linux',
    hostHome: '/home/user',
  }
  let notifications = 0
  const infoSync = createRelayInfoSync({
    clock,
    infoRefreshMs: overrides.infoRefreshMs ?? 30_000,
    relayProtocol: 1,
    transport: {
      requestTimeoutMs: 5_000,
      fetchJsonWithTimeout,
    },
    currentCredentials: () => ({ url: 'https://relay.example.com', token: 'tok' }),
    getCredentialsDigest: () => credentialsDigest,
    getState: () => state,
    isStopped: () => stopped,
    isConnectInFlight: () => connectInFlight,
    getHandshakeInfo: () => handshakeInfo,
    setHandshakeInfo: (next) => { handshakeInfo = next },
    notify: () => { notifications += 1 },
  })
  return {
    clock,
    infoSync,
    get handshakeInfo() { return handshakeInfo },
    get notifications() { return notifications },
    setState(v) { state = v },
    setStopped(v) { stopped = v },
    setConnectInFlight(v) { connectInFlight = v },
    setDigest(v) { credentialsDigest = v },
  }
}

test('infoSync: queues deviceName while offline and flushes on onOnline', async () => {
  const pushed = []
  const h = makeHarness(async (url, init) => {
    pushed.push({ url, body: JSON.parse(String(init.body)) })
    return { ok: true, payload: { ok: true, name: 'Laptop' } }
  }, { state: 'offline', infoRefreshMs: 0 })

  h.infoSync.queueDeviceName('  Laptop  ')
  assert.equal(h.infoSync.deviceNameSyncing, true)
  assert.equal(pushed.length, 0)

  h.setState('online')
  h.infoSync.onOnline()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(pushed.length, 1)
  assert.deepEqual(pushed[0].body, { name: 'Laptop' })
  assert.equal(h.infoSync.deviceNameSyncing, false)
  assert.equal(h.handshakeInfo.deviceName, 'Laptop')
})

test('infoSync: concurrent refreshInfo during deviceName push drops stale pre-push server record', async () => {
  let resolvePush
  const h = makeHarness(async (url) => {
    if (String(url).endsWith('/device/name')) {
      return await new Promise((resolve) => { resolvePush = resolve })
    }
    return {
      ok: true,
      payload: {
        ok: true,
        relayProtocol: 1,
        serverName: 'InitialServer',
        deviceName: 'StalePrePushName',
      },
    }
  }, { infoRefreshMs: 0 })

  h.infoSync.queueDeviceName('FreshName')
  assert.equal(h.infoSync.deviceNameSyncing, true)

  // Heartbeat with stale deviceName must be suppressed while push is in flight.
  h.infoSync.applyInfoDelta('RenamedServer', 'StaleHeartbeat')
  assert.equal(h.handshakeInfo.serverName, 'RenamedServer')
  assert.equal(h.handshakeInfo.deviceName, 'OldName')

  // Overlapping refreshInfo sees push in flight and must not overwrite with StalePrePushName.
  await h.infoSync.refreshInfo()
  assert.equal(h.handshakeInfo.deviceName, 'OldName')

  resolvePush({ ok: true, payload: { ok: true, name: 'FreshName' } })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(h.infoSync.deviceNameSyncing, false)
  assert.equal(h.handshakeInfo.deviceName, 'FreshName')

  // Heartbeat is still suppressed while FreshName is authoritative.
  h.infoSync.applyInfoDelta(undefined, 'OldHeartbeat')
  assert.equal(h.handshakeInfo.deviceName, 'FreshName')

  // A clean refreshInfo confirms the server's latest record and retires local authority.
  await h.infoSync.refreshInfo()
  assert.equal(h.handshakeInfo.deviceName, 'StalePrePushName')
})

test('infoSync: periodic refresh uses canonicalJson for plugins and stop() cancels timer', async () => {
  let refreshCount = 0
  const h = makeHarness(async () => {
    refreshCount += 1
    // Same plugin entry with different key order: should NOT trigger notify().
    return {
      ok: true,
      payload: {
        ok: true,
        relayProtocol: 1,
        serverName: 'InitialServer',
        deviceName: 'OldName',
        plugins: { alpha: { routes: [], digest: 'd1', version: '1.0.0' } },
        capabilities: ['models/catalog'],
        hostPlatform: 'linux',
        hostHome: '/home/user',
      },
    }
  }, { infoRefreshMs: 10_000 })

  h.infoSync.onOnline()
  assert.equal(h.clock.activeTimerCount, 1)
  h.clock.advance(10_000)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(refreshCount, 1)
  assert.equal(h.notifications, 0)
  assert.equal(h.clock.activeTimerCount, 1)

  h.infoSync.stop()
  assert.equal(h.clock.activeTimerCount, 0)
})

test('infoSync: A->B->A while B is in flight sends B then A and converges to A', async () => {
  const sent = []
  const resolvers = []
  const h = makeHarness(async (_url, init) => {
    const { name } = JSON.parse(String(init.body))
    sent.push(name)
    return await new Promise((resolve) => {
      resolvers.push(() => resolve({ ok: true, payload: { ok: true, name } }))
    })
  }, {
    infoRefreshMs: 0,
    handshakeInfo: {
      relayProtocol: 1,
      serverId: 'srv-1',
      serverName: 'InitialServer',
      dshVersion: '0.4.0',
      fingerprints: {},
      deviceName: 'A',
    },
  })

  h.infoSync.queueDeviceName('B')
  assert.equal(h.infoSync.deviceNameSyncing, true)
  assert.deepEqual(sent, ['B'])

  // Revert back to A before B completes: must be queued rather than treated as a no-op.
  h.infoSync.queueDeviceName('A')
  assert.equal(h.infoSync.deviceNameSyncing, true)
  assert.deepEqual(sent, ['B'])

  // Complete B; the single-flight drain loop immediately pushes A.
  resolvers[0]()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(sent, ['B', 'A'])
  assert.equal(h.infoSync.deviceNameSyncing, true)
  assert.equal(h.handshakeInfo.deviceName, 'B')

  // Complete A; final synced state matches the user's last save (A).
  resolvers[1]()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(sent, ['B', 'A'])
  assert.equal(h.infoSync.deviceNameSyncing, false)
  assert.equal(h.handshakeInfo.deviceName, 'A')
})

test('infoSync: rapid A->B->C serializes pushes so stale B never overwrites C and syncing stays true until C settles', async () => {
  const sent = []
  let inFlight = 0
  let maxInFlight = 0
  const resolvers = []
  const h = makeHarness(async (_url, init) => {
    const { name } = JSON.parse(String(init.body))
    sent.push(name)
    inFlight += 1
    if (inFlight > maxInFlight) maxInFlight = inFlight
    return await new Promise((resolve) => {
      resolvers.push(() => {
        inFlight -= 1
        resolve({ ok: true, payload: { ok: true, name } })
      })
    })
  }, {
    infoRefreshMs: 0,
    handshakeInfo: {
      relayProtocol: 1,
      serverId: 'srv-1',
      serverName: 'InitialServer',
      dshVersion: '0.4.0',
      fingerprints: {},
      deviceName: 'A',
    },
  })

  h.infoSync.queueDeviceName('B')
  h.infoSync.queueDeviceName('C')
  assert.equal(maxInFlight, 1)
  assert.deepEqual(sent, ['B'])
  assert.equal(h.infoSync.deviceNameSyncing, true)

  // Finishing B starts C next without ever allowing concurrent out-of-order completion.
  resolvers[0]()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(maxInFlight, 1)
  assert.deepEqual(sent, ['B', 'C'])
  assert.equal(h.infoSync.deviceNameSyncing, true)
  assert.equal(h.handshakeInfo.deviceName, 'B')

  resolvers[1]()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(maxInFlight, 1)
  assert.deepEqual(sent, ['B', 'C'])
  assert.equal(h.infoSync.deviceNameSyncing, false)
  assert.equal(h.handshakeInfo.deviceName, 'C')
})

test('infoSync: A->B->A with offline drop and non-handshake onOnline() still pushes A', async () => {
  const sent = []
  const resolvers = []
  const h = makeHarness(async (_url, init) => {
    const { name } = JSON.parse(String(init.body))
    sent.push(name)
    return await new Promise((resolve) => {
      resolvers.push(() => resolve({ ok: true, payload: { ok: true, name } }))
    })
  }, {
    infoRefreshMs: 0,
    handshakeInfo: {
      relayProtocol: 1,
      serverId: 'srv-1',
      serverName: 'InitialServer',
      dshVersion: '0.4.0',
      fingerprints: {},
      deviceName: 'A',
    },
  })

  h.infoSync.queueDeviceName('B')
  h.infoSync.queueDeviceName('A')
  assert.deepEqual(sent, ['B'])

  // Drop offline before B's response arrives; handshakeInfo.deviceName remains stale 'A'.
  h.setState('offline')
  resolvers[0]()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(h.infoSync.deviceNameSyncing, true)
  assert.equal(h.handshakeInfo.deviceName, 'A')

  // Recover online without a fresh handshake (simulating an in-flight invoke succeeding).
  h.setState('online')
  h.infoSync.onOnline()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(sent, ['B', 'A'])
  assert.equal(h.infoSync.deviceNameSyncing, true)

  resolvers[1]()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(h.infoSync.deviceNameSyncing, false)
  assert.equal(h.handshakeInfo.deviceName, 'A')
})

test('infoSync: failed push B while online followed by revert to A pushes A instead of dropping against stale cache', async () => {
  const sent = []
  const h = makeHarness(async (_url, init) => {
    const { name } = JSON.parse(String(init.body))
    sent.push(name)
    if (sent.length === 1) return { ok: false, payload: undefined }
    return { ok: true, payload: { ok: true, name } }
  }, {
    infoRefreshMs: 0,
    handshakeInfo: {
      relayProtocol: 1,
      serverId: 'srv-1',
      serverName: 'InitialServer',
      dshVersion: '0.4.0',
      fingerprints: {},
      deviceName: 'A',
    },
  })

  h.infoSync.queueDeviceName('B')
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(sent, ['B'])
  assert.equal(h.infoSync.deviceNameSyncing, true)

  // Revert to A after B failed (gateway may have persisted B before the error).
  h.infoSync.queueDeviceName('A')
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(sent, ['B', 'A'])
  assert.equal(h.infoSync.deviceNameSyncing, false)
  assert.equal(h.handshakeInfo.deviceName, 'A')
})


