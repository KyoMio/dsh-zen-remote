'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const {
  HEALTH_PROBE_TIMEOUT_CAP_MS,
  NETWORK_HINT_MIN_GAP_MS,
  createRelayHealthProbe,
} = require('../lib/relay-client/health-probe.js')

function makeClock(start = 10_000) {
  let now = start
  return {
    now: () => now,
    setTimeout: () => 0,
    clearTimeout: () => {},
    random: () => 0,
    advance(ms) { now += ms },
  }
}

test('healthProbe.probeHealth: deduplicates in-flight calls and enforces 8000ms cap without margin', async () => {
  let calls = 0
  let observedTimeout = null
  let resolveFetch
  const probe = createRelayHealthProbe({
    clock: makeClock(),
    transport: {
      requestTimeoutMs: 25_000,
      fetchWithTimeout: (_url, _init, timeoutMs) => {
        calls += 1
        observedTimeout = timeoutMs
        return new Promise((resolve) => { resolveFetch = resolve })
      },
    },
    requireCredentials: () => ({ url: 'https://relay.example.com', token: 'tok' }),
    getState: () => 'online',
    isStopped: () => false,
    cancelRetry: () => {},
    triggerConnect: () => {},
  })

  const p1 = probe.probeHealth()
  const p2 = probe.probeHealth()
  assert.equal(calls, 1)
  assert.equal(observedTimeout, HEALTH_PROBE_TIMEOUT_CAP_MS)
  resolveFetch(new Response('', { status: 200 }))
  assert.deepEqual(await Promise.all([p1, p2]), [true, true])
})

test('healthProbe.invalidate: discards stale in-flight result and allows fresh probe', async () => {
  const resolvers = []
  const probe = createRelayHealthProbe({
    clock: makeClock(),
    transport: {
      requestTimeoutMs: 5_000,
      fetchWithTimeout: () => new Promise((resolve) => { resolvers.push(resolve) }),
    },
    requireCredentials: () => ({ url: 'https://relay.example.com', token: 'tok' }),
    getState: () => 'online',
    isStopped: () => false,
    cancelRetry: () => {},
    triggerConnect: () => {},
  })

  const stale = probe.probeHealth()
  probe.invalidate()
  const fresh = probe.probeHealth()
  assert.equal(resolvers.length, 2)

  resolvers[0](new Response('', { status: 200 }))
  resolvers[1](new Response('', { status: 200 }))
  assert.equal(await stale, false)
  assert.equal(await fresh, true)
})

test('healthProbe.networkRestored: fires only from offline and throttles within NETWORK_HINT_MIN_GAP_MS', () => {
  const clock = makeClock(10_000)
  let state = 'online'
  let stopped = false
  let cancels = 0
  let connects = 0
  const probe = createRelayHealthProbe({
    clock,
    transport: {
      requestTimeoutMs: 5_000,
      fetchWithTimeout: async () => new Response('', { status: 200 }),
    },
    requireCredentials: () => ({ url: 'https://relay.example.com', token: 'tok' }),
    getState: () => state,
    isStopped: () => stopped,
    cancelRetry: () => { cancels += 1 },
    triggerConnect: () => { connects += 1 },
  })

  assert.equal(probe.networkRestored(), false)
  state = 'offline'
  assert.equal(probe.networkRestored(), true)
  assert.equal(cancels, 1)
  assert.equal(connects, 1)

  clock.advance(NETWORK_HINT_MIN_GAP_MS - 1)
  assert.equal(probe.networkRestored(), false)

  clock.advance(1)
  assert.equal(probe.networkRestored(), true)
  assert.equal(connects, 2)

  stopped = true
  clock.advance(NETWORK_HINT_MIN_GAP_MS)
  assert.equal(probe.networkRestored(), false)
})
