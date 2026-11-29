import assert from 'node:assert/strict'
import test from 'node:test'
import { PeerEdgeRelay } from '../lib/peer/edge-relay.js'

test('idle edge discovery backs off and probes do not request send connections', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  const catalog = {
    type: 'relay-catalog',
    relays: [{ relayId: 'one', origin: 'http://127.0.0.1:39101' }, { relayId: 'two', origin: 'http://127.0.0.1:39102' }],
    residences: [{ relayId: 'one', nodeId: '01234567', generation: 1, expiresAt: 900_000 }],
  }
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }))
  const controls = []
  const relay = new PeerEdgeRelay({
    identity: { nodeId: 'abcdef01', publicKeyHex: '', privateKeyHex: '' },
    control(message) {
      controls.push(message)
      if (message.type === 'relay-ticket') relay.handle({ type: 'relay-ticket', requestId: message.requestId, ticket: null })
      if (message.type === 'relay-catalog') relay.handle(catalog)
    },
    receive() {},
    routeChanged() {},
    receiveRouteChanged() {},
  })
  t.after(() => relay.reset())
  relay.handle(catalog)
  await new Promise(setImmediate)
  assert.equal(fetch.mock.callCount(), 2)
  assert.equal(relay.probes.length, 2)
  assert.deepEqual(controls.map(({ purpose }) => purpose), ['receive', 'receive'])
  t.mock.timers.tick(30_000)
  await new Promise(setImmediate)
  assert.ok(controls.some(({ type }) => type === 'relay-catalog'))
  const idleProbes = fetch.mock.callCount()
  t.mock.timers.tick(299_999)
  await new Promise(setImmediate)
  assert.equal(fetch.mock.callCount(), idleProbes)
  t.mock.timers.tick(1)
  await new Promise(setImmediate)
  assert.equal(fetch.mock.callCount(), idleProbes + 2)
  assert.equal(controls.some(({ purpose }) => purpose === 'send'), false)
})
