'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

const {
  RelayError,
  createRelayTransportStateMachine,
} = require('../lib/relay-client.js')
const { RELAY_PROTOCOL } = require('../lib/relay-client/types.js')

function makeFakeClock(initialNow = 10_000, randomValue = 0) {
  let now = initialNow
  let nextId = 1
  const timers = new Map()
  const ctrl = {
    randomValue,
    clock: {
      now: () => now,
      random: () => ctrl.randomValue,
      setTimeout: (fn, ms) => {
        const id = nextId++
        timers.set(id, { id, fn, delay: ms, dueAt: now + ms })
        return id
      },
      clearTimeout: (handle) => {
        timers.delete(handle)
      },
    },
    pendingTimers() {
      return [...timers.values()].sort((a, b) => a.dueAt - b.dueAt || a.id - b.id)
    },
    advance(ms) {
      const target = now + ms
      while (true) {
        const due = [...timers.values()]
          .filter((t) => t.dueAt <= target)
          .sort((a, b) => a.dueAt - b.dueAt || a.id - b.id)
        if (due.length === 0) break
        const next = due[0]
        timers.delete(next.id)
        now = next.dueAt
        next.fn()
      }
      now = target
    },
  }
  return ctrl
}

function makeHandshakePayload(overrides = {}) {
  return {
    ok: true,
    relayProtocol: RELAY_PROTOCOL,
    serverId: 'srv-1',
    serverName: 'Host A',
    dshVersion: '0.2.5',
    fingerprints: { session: 'fp-1' },
    deviceName: 'Old Device',
    ...overrides,
  }
}

test('state machine rejects connect without credentials and transitions unpaired -> connecting -> online', async () => {
  const fake = makeFakeClock()
  let serverUrl = undefined
  let token = undefined
  const transitions = []

  const sm = createRelayTransportStateMachine({
    getServerUrl: () => serverUrl,
    getToken: () => token,
    clock: fake.clock,
    infoRefreshMs: 0,
    computeOwnFingerprints: () => ({ session: 'fp-1' }),
    hooks: {
      performHandshake: async () => makeHandshakePayload(),
      performPushDeviceName: async (_creds, name) => ({ ok: true, name }),
      performRefreshHandshake: async () => makeHandshakePayload(),
    },
  })

  sm.subscribe((state) => transitions.push(state))
  assert.equal(sm.state, 'unpaired')

  await assert.rejects(
    () => sm.connect(),
    (err) => err instanceof RelayError && err.code === 'unpaired',
  )

  serverUrl = 'https://host.example/'
  token = 'tok-1'
  const info = await sm.connect()
  assert.equal(info.serverId, 'srv-1')
  assert.equal(info.serverName, 'Host A')
  assert.equal(sm.state, 'online')
  assert.deepEqual(sm.compat?.identical, ['session'])
  assert.deepEqual(sm.compat?.different, [])
  assert.ok(sm.lastHandshakeDigest)
  assert.deepEqual(transitions, ['connecting', 'online'])
  sm.stop()
})

test('protocol mismatch transitions to incompatible without scheduling retries', async () => {
  const fake = makeFakeClock()
  const sm = createRelayTransportStateMachine({
    getServerUrl: () => 'https://host.example',
    getToken: () => 'tok-1',
    clock: fake.clock,
    infoRefreshMs: 0,
    hooks: {
      performHandshake: async () => makeHandshakePayload({ relayProtocol: 999 }),
      performPushDeviceName: async () => ({ ok: false }),
      performRefreshHandshake: async () => ({ ok: false }),
    },
  })

  await assert.rejects(
    () => sm.connect(),
    (err) => err instanceof RelayError && err.code === 'incompatible',
  )
  assert.equal(sm.state, 'incompatible')
  assert.equal(sm.lastError, 'incompatible')
  assert.equal(sm.nextRetryAt, null)
  assert.equal(fake.pendingTimers().length, 0)
  sm.stop()
})

test('online transition executes side effects in exact order: resetRetry -> armInfoRefresh -> flushPendingDeviceName -> notify', async () => {
  const fake = makeFakeClock(50_000, 0)
  const events = []
  let handshakeCalls = 0

  const sm = createRelayTransportStateMachine({
    getServerUrl: () => 'https://host.example',
    getToken: () => 'tok-1',
    clock: fake.clock,
    infoRefreshMs: 30_000,
    hooks: {
      performHandshake: async () => {
        handshakeCalls += 1
        if (handshakeCalls === 1) throw new RelayError('offline', 'first attempt failed')
        return makeHandshakePayload({ deviceName: 'Server Name' })
      },
      performPushDeviceName: async (_creds, name) => {
        events.push(`push:${name}:timers=${fake.pendingTimers().length}:lastError=${String(sm.lastError)}`)
        return { ok: true, name }
      },
      performRefreshHandshake: async () => makeHandshakePayload(),
    },
  })

  // Fail once so retry timer & lastError are armed
  await assert.rejects(() => sm.connect())
  assert.equal(sm.state, 'offline')
  assert.equal(sm.lastError, 'offline')
  assert.equal(fake.pendingTimers().length, 1)

  // Queue a device rename while offline
  sm.queueDeviceName('Renamed Device')

  sm.subscribe((state) => {
    events.push(`notify:${state}:nextRetryAt=${String(sm.nextRetryAt)}:lastError=${String(sm.lastError)}`)
  })

  await sm.connect()
  assert.equal(sm.state, 'online')
  // Confirm pushDeviceName ran AFTER resetRetry & armInfoRefresh (1 timer = info refresh, lastError = undefined)
  // and BEFORE notify('online')
  assert.deepEqual(events, [
    'notify:connecting:nextRetryAt=51000:lastError=offline',
    'push:Renamed Device:timers=1:lastError=undefined',
    'notify:online:nextRetryAt=null:lastError=undefined',
  ])
  // Wait for pushDeviceName microtask to confirm and update handshakeInfo
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(sm.handshakeInfo?.deviceName, 'Renamed Device')
  sm.stop()
})

test('exponential backoff ladder follows [1000, 2000, 5000, 10000, 30000, 30000] with 0-20% jitter and resets on online', async () => {
  const fake = makeFakeClock(100_000, 0)
  let shouldSucceed = false
  const sm = createRelayTransportStateMachine({
    getServerUrl: () => 'https://host.example',
    getToken: () => 'tok-1',
    clock: fake.clock,
    infoRefreshMs: 0,
    hooks: {
      performHandshake: async () => {
        if (!shouldSucceed) throw new RelayError('offline', 'down')
        return makeHandshakePayload()
      },
      performPushDeviceName: async (_creds, name) => ({ ok: true, name }),
      performRefreshHandshake: async () => makeHandshakePayload(),
    },
  })

  // Step 0: 1000ms (random = 0 -> 0% jitter)
  await assert.rejects(() => sm.connect())
  assert.equal(fake.pendingTimers()[0].delay, 1000)

  // Step 1: 2000ms * 1.2 = 2400ms (random = 1 -> 20% jitter)
  fake.randomValue = 1
  fake.advance(1000)
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(fake.pendingTimers()[0].delay, 2400)

  // Step 2: 5000ms (random = 0)
  fake.randomValue = 0
  fake.advance(2400)
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(fake.pendingTimers()[0].delay, 5000)

  // Step 3: 10000ms
  fake.advance(5000)
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(fake.pendingTimers()[0].delay, 10_000)

  // Step 4: 30000ms
  fake.advance(10_000)
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(fake.pendingTimers()[0].delay, 30_000)

  // Step 5: capped at 30000ms
  fake.advance(30_000)
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(fake.pendingTimers()[0].delay, 30_000)

  // Succeed on next attempt -> retryAttempt resets back to 1000ms on future failure
  shouldSucceed = true
  fake.advance(30_000)
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(sm.state, 'online')
  assert.equal(fake.pendingTimers().length, 0)

  shouldSucceed = false
  sm.setState('offline')
  assert.equal(fake.pendingTimers()[0].delay, 1000)
  sm.stop()
})

test('credentialsChanged invalidates state, handshakeInfo, compat, previewCache, and healthProbeEpoch', async () => {
  const fake = makeFakeClock()
  let token = 'tok-a'
  const sm = createRelayTransportStateMachine({
    getServerUrl: () => 'https://host.example',
    getToken: () => token,
    clock: fake.clock,
    infoRefreshMs: 0,
    computeOwnFingerprints: () => ({ session: 'fp-1' }),
    hooks: {
      performHandshake: async () => makeHandshakePayload(),
      performPushDeviceName: async (_creds, name) => ({ ok: true, name }),
      performRefreshHandshake: async () => makeHandshakePayload(),
    },
  })

  await sm.connect()
  sm.previewCache.set('k1', 'v1', { a: 1 })
  const epochBefore = sm.healthProbeEpoch
  assert.equal(sm.state, 'online')
  assert.ok(sm.previewCache.get('k1'))

  // Calling with unchanged credentials is a no-op
  sm.credentialsChanged()
  assert.equal(sm.state, 'online')
  assert.equal(sm.healthProbeEpoch, epochBefore)

  // Changing token resets cached state and immediately starts a fresh connect()
  sm.snapshotUnsupported = true
  const digestBefore = sm.credentialsDigest
  token = 'tok-b'
  sm.credentialsChanged()
  assert.equal(sm.state, 'connecting')
  assert.notEqual(sm.credentialsDigest, digestBefore)
  assert.equal(sm.snapshotUnsupported, false)
  assert.equal(sm.compat, undefined)
  assert.equal(sm.previewCache.get('k1'), undefined)
  assert.equal(sm.healthProbeEpoch, epochBefore + 1)

  // Clearing credentials transitions to unpaired without reconnecting
  token = undefined
  sm.credentialsChanged()
  assert.equal(sm.state, 'unpaired')
  sm.stop()
})

test('networkRestored throttles within 3000ms and applyInfoDelta respects authoritative deviceName', async () => {
  const fake = makeFakeClock(20_000, 0)
  let handshakeCount = 0
  let shouldFail = true

  const sm = createRelayTransportStateMachine({
    getServerUrl: () => 'https://host.example',
    getToken: () => 'tok-1',
    clock: fake.clock,
    infoRefreshMs: 0,
    hooks: {
      performHandshake: async () => {
        handshakeCount += 1
        if (shouldFail) throw new RelayError('offline', 'down')
        return makeHandshakePayload({ serverName: 'Host A', deviceName: 'Initial' })
      },
      performPushDeviceName: async (_creds, name) => ({ ok: true, name }),
      performRefreshHandshake: async () => makeHandshakePayload(),
    },
  })

  await assert.rejects(() => sm.connect())
  assert.equal(handshakeCount, 1)

  // First networkRestored triggers reconnect
  assert.equal(sm.networkRestored(), true)
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(handshakeCount, 2)

  // Second networkRestored within 3000ms is throttled
  fake.advance(1000)
  assert.equal(sm.networkRestored(), false)

  // After 3000ms gap, networkRestored triggers again and succeeds
  fake.advance(2000)
  await Promise.resolve()
  await Promise.resolve()
  shouldFail = false
  assert.equal(sm.networkRestored(), true)
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(sm.state, 'online')

  // Before local push, applyInfoDelta updates both serverName and deviceName
  sm.applyInfoDelta('Host B', 'From Stream')
  assert.equal(sm.handshakeInfo?.serverName, 'Host B')
  assert.equal(sm.handshakeInfo?.deviceName, 'From Stream')

  // After confirmed local push, deviceName becomes authoritative so applyInfoDelta won't clobber it
  sm.queueDeviceName('Authoritative Name')
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(sm.handshakeInfo?.deviceName, 'Authoritative Name')

  sm.applyInfoDelta('Host C', 'Stale Stream Name')
  assert.equal(sm.handshakeInfo?.serverName, 'Host C')
  assert.equal(sm.handshakeInfo?.deviceName, 'Authoritative Name')

  sm.stop()
  assert.equal(sm.stopped, true)
  assert.equal(fake.pendingTimers().length, 0)
})
