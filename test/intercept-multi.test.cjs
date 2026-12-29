/* dsh-zen-remote · multi-server intercept routing (src/intercept.ts, MS-3)
 *
 * The POOL half of installIntercept: two fake relay clients behind a fake
 * pool, exercising the per-serverId routing of single calls and session
 * streams, the multi-server merge of the three global reads + modelCatalog,
 * and the per-server pending-event cancel discipline of the merged $events
 * stream. The single-relay behavior stays pinned by intercept.test.cjs —
 * this file only drives `pool:`, and the two must never disagree about the
 * wire shapes.
 */
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createCleanupStack } = require('./helpers/cleanup.cjs')
const { waitFor } = require('./helpers/wait.cjs')

const { installIntercept } = require('../lib/intercept.js')
const { createSessionHistoryCache } = require('../lib/session-history-cache.js')
const { createRelayClient, RelayError } = require('../lib/relay-client.js')
const { createRelayHandler, loadServerId } = require('../lib/relay-server.js')
const { createShareStore } = require('../lib/share-store.js')
const { toVirtual, VIRTUAL_GROUP_NAME_MARK: MARK, encodeServerIdZeroWidth } = require('../lib/virtual-id.js')

const SID_A = 'aaa11111'
const SID_B = 'bbb22222'
const VA = (id) => toVirtual(SID_A, id)
const VB = (id) => toVirtual(SID_B, id)
// MS-4: a remote model group's heading carries the server id's 32 zero-width
// bits between two marks, BEFORE the display name — the browser half reads
// the server back out of the heading text alone.
const MARK_A = encodeServerIdZeroWidth(SID_A)
const MARK_B = encodeServerIdZeroWidth(SID_B)

class FakeTypertGateway {
  constructor(spec = {}) {
    this.spec = spec
    this.rpcCalls = []
    this.streamCalls = []
    this.wireStream = {
      open: (endpoint, payload, uplink, peer, signal) => this.openWireStream(endpoint, payload, uplink, peer, signal, { signal }),
    }
    this.rpcBridge = (endpoint, payload, signal, peer) => this.dispatchRpc(endpoint, payload, signal, peer)
    this.wireTap = (endpoint, payload, uplink, peer, signal, control) => this.openWireStream(endpoint, payload, uplink, peer, control.signal, control)
  }
  operatorPeer() { return { id: 'operator-peer' } }
  dispatchRpc(endpoint, payload, signal, peer) {
    this.rpcCalls.push({ endpoint, payload, signal, peer })
    const scripted = this.spec.rpc ? this.spec.rpc[endpoint] : undefined
    if (scripted !== undefined) return Promise.resolve(scripted)
    return Promise.resolve({ ok: true, value: { endpoint } })
  }
  async openWireStream(endpoint, payload, uplink, peer, signal, control) {
    this.streamCalls.push({ endpoint, payload, uplink, peer, signal, control })
    const scripted = this.spec.stream ? this.spec.stream[endpoint] : undefined
    if (scripted instanceof Error) {
      return (async function* () { throw scripted })()
    }
    return (async function* () {
      for (const frame of scripted ?? [{ type: 'baseline', value: { items: [] } }]) yield frame
    })()
  }
}

/** A controllable stream leg: the test pushes frames, finishes it, throws,
 * and the generator honors its signal like the real relay client does. */
function createGate(signal) {
  const pending = []
  let wake = () => {}
  let finished = false
  const iterable = (async function* () {
    const onAbort = () => { finished = true; wake() }
    if (signal?.aborted) return
    signal?.addEventListener('abort', onAbort)
    try {
      while (true) {
        if (pending.length > 0) {
          const next = pending.shift()
          if (next.kind === 'frame') yield next.frame
          else if (next.kind === 'throw') throw next.error
          else return
        } else if (finished) {
          return
        } else {
          await new Promise((resolve) => { wake = resolve })
        }
      }
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  })()
  return {
    iterable,
    push: (frame) => { pending.push({ kind: 'frame', frame }); wake() },
    finish: () => { finished = true; wake() },
    throwNow: (error) => { pending.push({ kind: 'throw', error }); wake() },
    get aborted() { return signal?.aborted === true },
  }
}

/** One fake relay client per pooled server: online with a handshake by
 * default, records every invoke/openStream/postEventResult, hands out
 * independent controllable gates per openStream. */
function createMultiRelay(serverId, overrides = {}) {
  const listeners = new Set()
  const relay = {
    serverId,
    state: 'online',
    compat: undefined,
    handshakeInfo: { relayProtocol: 1, serverId, serverName: 'server', dshVersion: '0.0.0', fingerprints: {} },
    invokes: [],
    streams: [],
    results: [],
    invokeValues: {},
    invokeThrow: undefined,
    resultValue: undefined,
    resultThrow: undefined,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    transition(state) {
      relay.state = state
      for (const listener of [...listeners]) listener(state)
    },
    invoke(namespace, method, args, signal) {
      relay.invokes.push({ namespace, method, args, signal })
      const staged = relay.invokeValues[`${namespace}/${method}`]
      if (staged !== undefined) return Promise.resolve(staged)
      if (relay.invokeThrow) return Promise.reject(relay.invokeThrow)
      return Promise.resolve({ whatever: true })
    },
    postEventResult(eventId, result, signal) {
      relay.results.push({ eventId, result, signal })
      if (relay.resultThrow) return Promise.reject(relay.resultThrow)
      return Promise.resolve(relay.resultValue)
    },
    openStream(namespace, method, args, signal) {
      const gate = createGate(signal)
      relay.streams.push({ namespace, method, args, gate, get aborted() { return signal?.aborted === true } })
      return gate.iterable
    },
    ...overrides,
  }
  return relay
}

/** A hand-rolled pool double: the test controls the pairing order and the
 * display names (already derived — deriveDisplayServerNames itself is
 * pinned by relay-pool.test.cjs), plus add/remove + a change broadcast. */
function createFakePool(initial = []) {
  const views = [...initial]
  return {
    entries: () => views.map((view) => ({ ...view })),
    getByServerId(serverId) {
      const found = views.find((view) => view.serverId === serverId)
      return found === undefined ? undefined : { ...found }
    },
    add(view) { views.push(view) },
    remove(entryId) {
      const index = views.findIndex((view) => view.entryId === entryId)
      if (index >= 0) views.splice(index, 1)
    },
    views,
  }
}

function makeEntry(serverId, displayName, client) {
  return {
    entryId: `entry-${serverId ?? Math.random().toString(16).slice(2, 10)}`,
    serverUrl: `http://${serverId ?? 'pending'}.test:3088`,
    serverId,
    serverName: displayName,
    displayName,
    client,
    createdAt: 1_700_000_000_000,
  }
}

function makeLog() {
  const lines = []
  return { lines, log: (format, ...args) => lines.push([format, ...args]) }
}

function installPool(raw, pool, overrides = {}) {
  const logging = makeLog()
  const handle = installIntercept({
    raw,
    pool,
    ...(overrides.getCurrentSession !== undefined ? { getCurrentSession: overrides.getCurrentSession } : {}),
    ...(overrides.clock !== undefined ? { clock: overrides.clock } : {}),
    ...(overrides.createSessionInventorySlot !== undefined ? { createSessionInventorySlot: overrides.createSessionInventorySlot } : {}),
    log: logging.log,
  })
  // The pool-mode install fires one proactive modelCatalog fetch per
  // already-online entry; tests assert their OWN calls' records.
  for (const entry of pool.entries()) entry.client.invokes.length = 0
  return { handle, ...logging }
}

/** The gateway for the merged-stream tests: the LOCAL stream is one
 * controllable gate, so the test drives the local side frame by frame. */
function createMergeGateway() {
  const gateway = new FakeTypertGateway()
  const localGate = createGate(undefined)
  gateway.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
    gateway.streamCalls.push({ endpoint, payload, uplink, peer, signal: legSignal, control })
    return localGate.iterable
  }
  return { gateway, localGate }
}

/** Read exactly `count` frames, failing loudly on a stall. */
async function readSome(iterator, count, ms = 2000) {
  const frames = []
  for (let i = 0; i < count; i += 1) {
    let timer
    const result = await Promise.race([
      iterator.next(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out waiting for merged frame ${frames.length + 1}/${count}`)), ms)
      }),
    ]).finally(() => clearTimeout(timer))
    if (result.done) throw new Error(`merged stream ended after ${frames.length} of ${count} frames`)
    frames.push(result.value)
  }
  return frames
}

/** Let the fire-and-forget pumps settle a few microtask turns. */
async function settle(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

function bothRelays() {
  return { relayA: createMultiRelay(SID_A), relayB: createMultiRelay(SID_B) }
}

function bothPool(relayA, relayB) {
  return createFakePool([makeEntry(SID_A, 'MacBook-1', relayA), makeEntry(SID_B, 'MacBook-2', relayB)])
}

test('MS-3 routing: an invoke on server A\'s session travels only through A\'s client, restored and rewritten for A', async () => {
  const { relayA, relayB } = bothRelays()
  const pool = bothPool(relayA, relayB)
  const gateway = new FakeTypertGateway()
  const { handle } = installPool(gateway, pool)
  const envelope = await gateway.rpcBridge(
    'session/cancel',
    { args: { request: { sessionId: VA('session-x') } } },
    undefined,
    gateway.operatorPeer(),
  )
  assert.equal(relayA.invokes.length, 1, 'A\'s client served the call')
  assert.equal(relayB.invokes.length, 0, 'B\'s client never saw A\'s call')
  assert.deepEqual(relayA.invokes[0].args, { request: { sessionId: 'session-x' } }, 'the id traveled restored')
  assert.deepEqual(envelope, { ok: true, value: { whatever: true } })
  handle.uninstall()
})

test('MS-3 routing: a call carrying two servers\' virtual ids refuses remote-mismatch, neither client is touched', async () => {
  const { relayA, relayB } = bothRelays()
  const pool = bothPool(relayA, relayB)
  const gateway = new FakeTypertGateway()
  const { handle } = installPool(gateway, pool)
  const envelope = await gateway.rpcBridge(
    'subagents/prompt',
    { args: { request: { parentSessionId: VA('p1'), childSessionId: VB('c1') } } },
    undefined,
    gateway.operatorPeer(),
  )
  assert.equal(envelope.ok, false)
  assert.equal(envelope.error.code, 'remote-mismatch')
  assert.equal(relayA.invokes.length, 0)
  assert.equal(relayB.invokes.length, 0)
  handle.uninstall()
})

test('MS-3 routing: an empty pool and a pool of never-handshook entries both answer remote-offline', async () => {
  const gateway = new FakeTypertGateway()
  const empty = installPool(gateway, createFakePool([]))
  let envelope = await gateway.rpcBridge('session/cancel', { args: { request: { sessionId: VA('s') } } }, undefined, gateway.operatorPeer())
  assert.equal(envelope.ok, false)
  assert.equal(envelope.error.code, 'remote-offline')
  empty.handle.uninstall()

  const pendingClient = createMultiRelay(SID_A)
  const neverHandshook = createFakePool([makeEntry(undefined, 'pending', pendingClient)])
  const offline = installPool(gateway, neverHandshook)
  envelope = await gateway.rpcBridge('session/cancel', { args: { request: { sessionId: VA('s') } } }, undefined, gateway.operatorPeer())
  assert.equal(envelope.ok, false)
  assert.equal(envelope.error.code, 'remote-offline', 'no handshook server in the pool — the honest offline answer')
  assert.equal(pendingClient.invokes.length, 0)
  offline.handle.uninstall()
})

test('MS-3 routing: a handshook pool without the target server answers remote-mismatch', async () => {
  const { relayA } = bothRelays()
  const pool = createFakePool([makeEntry(SID_A, 'MacBook-1', relayA)])
  const gateway = new FakeTypertGateway()
  const { handle } = installPool(gateway, pool)
  const envelope = await gateway.rpcBridge('session/cancel', { args: { request: { sessionId: VB('s') } } }, undefined, gateway.operatorPeer())
  assert.equal(envelope.ok, false)
  assert.equal(envelope.error.code, 'remote-mismatch', 'the id names a server this pool does not serve')
  assert.equal(relayA.invokes.length, 0)
  handle.uninstall()
})

test('MS-3 routing: a WRITE whose target leg is offline refuses remote-offline without traveling', async () => {
  const { relayA, relayB } = bothRelays()
  const pool = bothPool(relayA, relayB)
  const gateway = new FakeTypertGateway()
  const { handle } = installPool(gateway, pool)
  relayB.transition('offline')
  const envelope = await gateway.rpcBridge('session/cancel', { args: { request: { sessionId: VB('s') } } }, undefined, gateway.operatorPeer())
  assert.equal(envelope.ok, false)
  assert.equal(envelope.error.code, 'remote-offline')
  assert.equal(relayB.invokes.length, 0)
  handle.uninstall()
})

test('MS-3 routing: $events/result routes by the eventId\'s serverId; a missing leg answers the stale-result silent ok', async () => {
  const { relayA, relayB } = bothRelays()
  const pool = bothPool(relayA, relayB)
  const gateway = new FakeTypertGateway()
  const { handle } = installPool(gateway, pool)
  const outcome = { ok: true, value: undefined }
  const envelope = await gateway.rpcBridge('$events/result', { args: { eventId: VB('tok.e1'), outcome } }, undefined, gateway.operatorPeer())
  assert.equal(relayB.results.length, 1, 'B\'s client answered the event')
  assert.deepEqual(relayB.results[0].eventId, 'tok.e1', 'the id traveled restored')
  assert.deepEqual(relayB.results[0].result, outcome)
  assert.equal(relayA.results.length, 0)
  assert.deepEqual(envelope, { ok: true, value: undefined })

  // The server left the pool: nothing can settle its events anymore — the
  // stale-result silent ok, never a refusal envelope (that would restart
  // the UI's whole $events generation).
  pool.remove(`entry-${SID_B}`)
  handle.notePoolEvent()
  const late = await gateway.rpcBridge('$events/result', { args: { eventId: VB('tok.e2'), outcome } }, undefined, gateway.operatorPeer())
  assert.deepEqual(late, { ok: true, value: undefined }, 'a removed leg answers silent ok')
  assert.equal(relayB.results.length, 1, 'and nothing traveled')
  handle.uninstall()
})

test('MS-3 routing: a session/follow on server B\'s session opens on B\'s client with B-rewritten frames', async () => {
  const { relayA, relayB } = bothRelays()
  const pool = bothPool(relayA, relayB)
  const gateway = new FakeTypertGateway()
  const { handle } = installPool(gateway, pool)
  const control = { signal: undefined }
  const iterable = gateway.wireTap(
    'session/follow',
    { args: { request: { address: { kind: 'session', sessionId: VB('s1'), assistantStream: true } } } },
    undefined,
    undefined,
    undefined,
    control,
  )
  await settle()
  assert.equal(relayB.streams.length, 1, 'B\'s client opened the stream')
  assert.equal(relayA.streams.length, 0, 'A\'s client was never touched')
  assert.deepEqual(relayB.streams[0].args.request.address.sessionId, 's1', 'the address traveled restored')
  relayB.streams[0].gate.push({ type: 'snapshot', header: { id: 's1' } })
  const iterator = (await iterable)[Symbol.asyncIterator]()
  const frames = await readSome(iterator, 1)
  assert.deepEqual(frames[0].header.id, VB('s1'), 'the snapshot id came back virtualized for B')
  await iterator.return?.(undefined)
  handle.uninstall()
})

function workspaceBaseline(workspaceId, title, sessionIds) {
  return { type: 'baseline', value: { items: [{ workspaceId, title, sessionIds }], archivedSessionIds: [], pinnedSessionIds: [] } }
}

test('MS-3 workspace merge: the order frame is [...A, ...B, ...local] in PAIRING order, whatever the connect order', async () => {
  const { relayA, relayB } = bothRelays()
  const pool = bothPool(relayA, relayB)
  const { gateway, localGate } = createMergeGateway()
  const slotEntryIds = []
  const { handle } = installPool(gateway, pool, {
    createSessionInventorySlot: (serverId) => {
      const slot = {
        replace() {},
        dispose() {},
      }
      slotEntryIds.push(serverId)
      return slot
    },
  })
  const stream = gateway.wireTap('workspace/follow', { args: {} }, undefined, undefined, undefined, { signal: undefined })
  const iterator = (await stream)[Symbol.asyncIterator]()

  // The generator body (and with it the per-server slot pumps) starts on the
  // first next() — push the local baseline and read it, THEN look for the
  // legs.
  localGate.push({ type: 'baseline', value: { items: [{ workspaceId: 'ws-local', title: '本地', sessionIds: [] }], archivedSessionIds: [], pinnedSessionIds: [] } })
  const [localBaseline] = await readSome(iterator, 1)
  assert.equal(localBaseline.type, 'baseline')
  await settle()
  const legA = relayA.streams.find((leg) => leg.namespace === 'workspace')
  const legB = relayB.streams.find((leg) => leg.namespace === 'workspace')
  assert.ok(legA && legB, 'each pooled server runs its own remote workspace pump')

  // B delivers FIRST (it connected first) — the pairing order still rules.
  // A remote baseline's whole update is 4 frames: upsert + the canonical
  // order/archived/pinned trio.
  legB.gate.push(workspaceBaseline('w-b', '工作区B', ['sb1']))
  const framesB = await readSome(iterator, 4)
  assert.equal(framesB[0].type, 'upsert')
  assert.equal(framesB[0].workspace.workspaceId, VB('w-b'))
  assert.equal(framesB[0].workspace.title, 'MacBook-2 · 工作区B', 'the pool display name titles the group')
  assert.deepEqual(framesB[1].workspaceIds, [VB('w-b'), 'ws-local'])

  legA.gate.push(workspaceBaseline('w-a', '工作区A', ['sa1']))
  const framesA = await readSome(iterator, 4)
  assert.equal(framesA[0].type, 'upsert')
  assert.equal(framesA[0].workspace.workspaceId, VA('w-a'))
  assert.equal(framesA[0].workspace.title, 'MacBook-1 · 工作区A')
  assert.deepEqual(
    framesA[1].workspaceIds,
    [VA('w-a'), VB('w-b'), 'ws-local'],
    'A joined AFTER B but still sorts first — pairing order, not connect order',
  )
  assert.deepEqual(slotEntryIds.sort(), [SID_A, SID_B], 'one inventory slot per server, keyed by serverId')

  await iterator.return?.(undefined)
  handle.uninstall()
})

test('MS-3 workspace merge: a local baseline after cached remote baselines composes all servers in pairing order', async () => {
  const { relayA, relayB } = bothRelays()
  const pool = bothPool(relayA, relayB)
  const { gateway, localGate } = createMergeGateway()
  const { handle } = installPool(gateway, pool)
  const stream = gateway.wireTap('workspace/follow', { args: {} }, undefined, undefined, undefined, { signal: undefined })
  const iterator = (await stream)[Symbol.asyncIterator]()

  // Start the generator (first next()), then cache both remote baselines.
  const started = iterator.next()
  const legA = relayA.streams.find((leg) => leg.namespace === 'workspace')
  const legB = relayB.streams.find((leg) => leg.namespace === 'workspace')
  assert.ok(legA && legB, 'each pooled server runs its own remote workspace pump')
  legA.gate.push(workspaceBaseline('w-a', '工作区A', ['sa1']))
  legB.gate.push(workspaceBaseline('w-b', '工作区B', []))
  await settle()
  // Nothing may have left the merged stream yet: the UI has seen nothing.
  localGate.push({ type: 'baseline', value: { items: [{ workspaceId: 'ws-local', title: '本地', sessionIds: [] }], archivedSessionIds: [], pinnedSessionIds: [] } })
  const firstResult = await started
  assert.equal(firstResult.done, false)
  const baseline = firstResult.value
  assert.equal(baseline.type, 'baseline')
  assert.deepEqual(
    baseline.value.items.map((item) => item.workspaceId),
    [VA('w-a'), VB('w-b'), 'ws-local'],
    'one baseline; all workspaces on connected servers (including empty ones) are shown in pairing order ahead of local',
  )
  const upserts = await readSome(iterator, 2)
  assert.deepEqual(
    upserts.map((frame) => frame.workspace.workspaceId),
    [VA('w-a'), VB('w-b')],
    'each shown server\'s upserts follow in pairing order',
  )

  await iterator.return?.(undefined)
  handle.uninstall()
})

test('MS-3 workspace merge: removing server A takes only A\'s group down and leaves B\'s pump untouched', async () => {
  const { relayA, relayB } = bothRelays()
  const pool = bothPool(relayA, relayB)
  const { gateway, localGate } = createMergeGateway()
  const { handle } = installPool(gateway, pool)
  const stream = gateway.wireTap('workspace/follow', { args: {} }, undefined, undefined, undefined, { signal: undefined })
  const iterator = (await stream)[Symbol.asyncIterator]()

  localGate.push({ type: 'baseline', value: { items: [{ workspaceId: 'ws-local', title: '本地', sessionIds: [] }], archivedSessionIds: [], pinnedSessionIds: [] } })
  await readSome(iterator, 1)
  await settle()
  const legA = relayA.streams.find((leg) => leg.namespace === 'workspace')
  const legB = relayB.streams.find((leg) => leg.namespace === 'workspace')
  assert.ok(legA && legB)
  // Both baselines: 4 frames each.
  legA.gate.push(workspaceBaseline('w-a', '工作区A', ['sa1']))
  legB.gate.push(workspaceBaseline('w-b', '工作区B', ['sb1']))
  await readSome(iterator, 8)
  await settle()

  pool.remove(`entry-${SID_A}`)
  handle.notePoolEvent()
  const [removeA, orderAfter, archivedAfter, pinnedAfter] = await readSome(iterator, 4)
  assert.deepEqual(removeA, { type: 'remove', workspaceId: VA('w-a') }, 'only A\'s workspace was removed')
  assert.deepEqual(orderAfter.workspaceIds, [VB('w-b'), 'ws-local'], 'the merged order was re-emitted without A')
  assert.deepEqual(archivedAfter.archivedSessionIds, [])
  assert.deepEqual(pinnedAfter.pinnedSessionIds, [])
  assert.equal(legB.aborted, false, 'B\'s pump was never aborted')
  assert.equal(legA.aborted, true, 'A\'s pump was cut')

  // B keeps working: its frames still merge (a remote pinned frame re-airs
  // the canonical trio — order/archived/pinned).
  legB.gate.push({ type: 'pinned', pinnedSessionIds: ['sb1'] })
  const pinnedUpdate = await readSome(iterator, 3)
  assert.deepEqual(pinnedUpdate[2].pinnedSessionIds, [VB('sb1')])

  await iterator.return?.(undefined)
  handle.uninstall()
})

test('MS-3 workspace merge: a display-name change re-upserts the group under the new title', async () => {
  const { relayA, relayB } = bothRelays()
  const pool = bothPool(relayA, relayB)
  const { gateway, localGate } = createMergeGateway()
  const { handle } = installPool(gateway, pool)
  const stream = gateway.wireTap('workspace/follow', { args: {} }, undefined, undefined, undefined, { signal: undefined })
  const iterator = (await stream)[Symbol.asyncIterator]()

  localGate.push({ type: 'baseline', value: { items: [{ workspaceId: 'ws-local', title: '本地', sessionIds: [] }], archivedSessionIds: [], pinnedSessionIds: [] } })
  await readSome(iterator, 1)
  await settle()
  const legA = relayA.streams.find((leg) => leg.namespace === 'workspace')
  assert.ok(legA)
  legA.gate.push(workspaceBaseline('w-a', '工作区A', ['sa1']))
  await readSome(iterator, 4)

  // A is renamed so the collision (and its -1 suffix) goes away — the fake
  // pool's views mutate exactly like deriveDisplayServerNames would on the
  // next entries() read.
  pool.views[0].displayName = 'desk'
  handle.notePoolEvent()
  const [renamed] = await readSome(iterator, 4)
  assert.equal(renamed.type, 'upsert')
  assert.equal(renamed.workspace.title, 'desk · 工作区A', 'the un-suffixed name now titles the group')

  await iterator.return?.(undefined)
  handle.uninstall()
})

test('MS-3 control merge: each server\'s control stream virtualizes into the main channel under its own ids', async () => {
  const { relayA, relayB } = bothRelays()
  const pool = bothPool(relayA, relayB)
  const { gateway, localGate } = createMergeGateway()
  const { handle } = installPool(gateway, pool)
  const stream = gateway.wireTap('session/control', { args: {} }, undefined, undefined, undefined, { signal: undefined })
  const iterator = (await stream)[Symbol.asyncIterator]()

  localGate.push({ type: 'baseline', value: { projections: {} } })
  const [baseline] = await readSome(iterator, 1)
  assert.equal(baseline.type, 'baseline')
  await settle()
  const legA = relayA.streams.find((leg) => leg.namespace === 'session' && leg.method === 'control')
  const legB = relayB.streams.find((leg) => leg.namespace === 'session' && leg.method === 'control')
  assert.ok(legA && legB, 'each pooled server runs its own control pump')

  legA.gate.push({ type: 'projection', sessionId: 's1', key: 'modelSelection', value: { lastUsed: { provider: 'prov', model: 'm1' } }, seq: 3 })
  legB.gate.push({ type: 'projection', sessionId: 's2', key: 'k', value: 1, seq: 7 })
  const [frameA, frameB] = await readSome(iterator, 2)
  assert.equal(frameA.sessionId, VA('s1'), 'A\'s projection carries A\'s virtual id')
  assert.equal(frameB.sessionId, VB('s2'), 'B\'s projection carries B\'s virtual id')
  // The modelSelection rewrite keys on the frame's OWN server (A).
  assert.equal(frameA.value.lastUsed.provider, VA('prov'))

  await iterator.return?.(undefined)
  handle.uninstall()
})

test('MS-3 control merge: local baseline before peer joins pool still forwards late peer live projections immediately', async () => {
  const pool = createFakePool([])
  const { gateway, localGate } = createMergeGateway()
  const { handle } = installPool(gateway, pool)
  const stream = gateway.wireTap('session/control', { args: {} }, undefined, undefined, undefined, { signal: undefined })
  const iterator = (await stream)[Symbol.asyncIterator]()

  // Local session/control emits baseline BEFORE any remote peer joins the pool.
  localGate.push({ type: 'baseline', value: { projections: {} } })
  const [baseline] = await readSome(iterator, 1)
  assert.equal(baseline.type, 'baseline')

  // Peer A joins/connects afterward: its control leg opens with localBaselineFrame already seeded,
  // so seq: 0 live projection frames must forward immediately without another local baseline.
  const relayA = createMultiRelay(SID_A)
  pool.add(makeEntry(SID_A, 'A', relayA))
  handle.notePoolEvent()
  await settle()
  const legA = relayA.streams.find((leg) => leg.namespace === 'session' && leg.method === 'control')
  assert.ok(legA, 'late peer opens its control leg upon joining the pool')

  legA.gate.push({
    type: 'projection',
    sessionId: 's-live',
    key: 'modelSelection',
    value: { lastUsed: null, next: { provider: 'prov', model: 'm2', reasoningEffort: 'high' } },
    seq: 0,
  })
  legA.gate.push({
    type: 'projection',
    sessionId: 's-live',
    key: 'agentPreset',
    value: { currentValue: 'preset-a' },
    seq: 0,
  })

  const frames = await readSome(iterator, 2)
  assert.deepEqual(frames[0], {
    type: 'projection',
    sessionId: VA('s-live'),
    key: 'modelSelection',
    value: { lastUsed: null, next: { provider: VA('prov'), model: 'm2', reasoningEffort: 'high' } },
    seq: 0,
    changes: [
      {
        key: 'modelSelection',
        val: { lastUsed: null, next: { provider: VA('prov'), model: 'm2', reasoningEffort: 'high' } },
      },
    ],
  })
  assert.deepEqual(frames[1], {
    type: 'projection',
    sessionId: VA('s-live'),
    key: 'agentPreset',
    value: { currentValue: 'preset-a' },
    seq: 0,
    changes: [
      {
        key: 'agentPreset',
        val: { currentValue: 'preset-a' },
      },
    ],
  })

  await iterator.return?.(undefined)
  handle.uninstall()
})

test('MS-3 session/list: every online server is fetched concurrently and merged in pairing order', async () => {
  const { relayA, relayB } = bothRelays()
  const pool = bothPool(relayA, relayB)
  relayA.invokeValues['session/list'] = { items: [{ sessionId: 'a1' }] }
  relayB.invokeValues['session/list'] = { items: [{ sessionId: 'b1' }] }
  const gateway = new FakeTypertGateway({ rpc: { 'session/list': { ok: true, value: { items: [{ sessionId: 'local1' }] } } } })
  const { handle } = installPool(gateway, pool)
  const envelope = await gateway.rpcBridge('session/list', { args: { _request: {} } }, undefined, gateway.operatorPeer())
  assert.equal(relayA.invokes.length, 1)
  assert.equal(relayB.invokes.length, 1)
  assert.deepEqual(
    envelope.value.items.map((row) => row.sessionId),
    ['local1', VA('a1'), VB('b1')],
  )
  handle.uninstall()
})

test('MS-3 session/list: an offline server is skipped, the online one still merges', async () => {
  const { relayA, relayB } = bothRelays()
  const pool = bothPool(relayA, relayB)
  relayB.transition('offline')
  relayA.invokeValues['session/list'] = { items: [{ sessionId: 'a1' }] }
  const gateway = new FakeTypertGateway({ rpc: { 'session/list': { ok: true, value: { items: [] } } } })
  const { handle } = installPool(gateway, pool)
  const envelope = await gateway.rpcBridge('session/list', { args: { _request: {} } }, undefined, gateway.operatorPeer())
  assert.equal(relayA.invokes.length, 1)
  assert.equal(relayB.invokes.length, 0, 'an offline leg is not asked')
  assert.deepEqual(envelope.value.items.map((row) => row.sessionId), [VA('a1')])
  handle.uninstall()
})

test('MS-3 modelCatalog: per-server caches, displayName-prefixed group names, offline merge from cache, gone after removal', async () => {
  const { relayA, relayB } = bothRelays()
  const pool = bothPool(relayA, relayB)
  relayA.invokeValues['session/modelCatalog'] = { groups: [{ id: 'prov-a', name: 'ProvA' }], routableProviders: ['prov-a'] }
  relayB.invokeValues['session/modelCatalog'] = { groups: [{ id: 'prov-b', name: 'ProvB' }], routableProviders: ['prov-b'] }
  const localCatalog = { ok: true, value: { groups: [{ id: 'local-prov', name: '本地' }], routableProviders: ['local-prov'] } }
  const gateway = new FakeTypertGateway({ rpc: { 'session/modelCatalog': localCatalog } })
  const { handle } = installPool(gateway, pool)

  const envelope = await gateway.rpcBridge('session/modelCatalog', { args: {} }, undefined, gateway.operatorPeer())
  assert.deepEqual(
    envelope.value.groups,
    [
      { id: 'local-prov', name: '本地' },
      { id: VA('prov-a'), name: `${MARK_A}MacBook-1 · ProvA` },
      { id: VB('prov-b'), name: `${MARK_B}MacBook-2 · ProvB` },
    ],
    'the group names carry each server\'s id bits and display name behind the invisible mark (MS-4 encoding)',
  )
  const callsAfterFirst = relayA.invokes.length + relayB.invokes.length
  assert.equal(callsAfterFirst, 2, 'one fetch per online server')

  relayA.transition('offline')
  const offlineEnvelope = await gateway.rpcBridge('session/modelCatalog', { args: {} }, undefined, gateway.operatorPeer())
  assert.deepEqual(offlineEnvelope.value.groups[1], { id: VA('prov-a'), name: `${MARK_A}MacBook-1 · ProvA` }, 'A\'s cache survives its outage')
  assert.equal(relayA.invokes.length, callsAfterFirst - 1, 'the offline leg was not asked again')

  pool.remove(`entry-${SID_A}`)
  handle.notePoolEvent()
  const goneEnvelope = await gateway.rpcBridge('session/modelCatalog', { args: {} }, undefined, gateway.operatorPeer())
  assert.deepEqual(
    goneEnvelope.value.groups.map((group) => group.id),
    ['local-prov', VB('prov-b')],
  )
  handle.uninstall()
})

function waterfall(eventId, agentId) {
  return { type: 'waterfall', event: 'tool', eventId, agentId, request: { toolName: 'shell' } }
}

test('MS-3 events: both servers\' waterfalls fold in under their own virtual ids; A dying cancels only A\'s pending events', async () => {
  const { relayA, relayB } = bothRelays()
  const pool = bothPool(relayA, relayB)
  const { gateway, localGate } = createMergeGateway()
  const { handle } = installPool(gateway, pool)
  const stream = gateway.wireTap('$events', { args: {} }, undefined, undefined, undefined, { signal: undefined })
  const iterator = (await stream)[Symbol.asyncIterator]()

  localGate.push({ type: 'ready' })
  // The local ready passes through, followed by the T52 catalog-refresh
  // emit the servers' fresh serving period synthesized (both were already
  // online when the stream opened).
  const [ready, refresh] = await readSome(iterator, 2)
  assert.equal(ready.type, 'ready', 'the local ready frame passes through')
  assert.deepEqual(refresh, { type: 'emit', event: 'llm/adapters-updated', args: [] })
  await settle()
  const legA = relayA.streams.find((leg) => leg.namespace === '$zr')
  const legB = relayB.streams.find((leg) => leg.namespace === '$zr')
  assert.ok(legA && legB, 'each pooled server runs its own $zr/events pump')

  legA.gate.push(waterfall('w1.e1', 'ag1'))
  legA.gate.push(waterfall('w1.e2', 'ag2'))
  legB.gate.push(waterfall('w2.e9', 'ag9'))
  // Two independent pumps interleave at the channel — arrival order across
  // servers is not deterministic, only per-server order is.
  const wfs = await readSome(iterator, 3)
  assert.deepEqual(
    wfs.map((frame) => frame.eventId).sort(),
    [VA('w1.e1'), VA('w1.e2'), VB('w2.e9')],
  )
  const wfA1 = wfs.find((frame) => frame.eventId === VA('w1.e1'))
  assert.equal(wfA1.agentId, VA('ag1'))
  assert.equal(wfs.find((frame) => frame.eventId === VB('w2.e9')).agentId, VB('ag9'))

  legA.gate.throwNow(new RelayError('offline', 'transport died'))
  const [cancelA1, cancelA2] = await readSome(iterator, 2)
  assert.deepEqual(cancelA1, { type: 'cancel', eventId: VA('w1.e1') })
  assert.deepEqual(cancelA2, { type: 'cancel', eventId: VA('w1.e2') })
  assert.equal(legB.aborted, false, 'B\'s pump was never touched')

  legB.gate.push(waterfall('w2.e10', 'ag10'))
  const [wfB2] = await readSome(iterator, 1)
  assert.equal(wfB2.eventId, VB('w2.e10'))

  // A reconnects: a fresh leg reopens on A's client and delivers again. Its
  // fresh serving period also re-airs the T52 catalog-refresh emit — read
  // that first, then the waterfall on the new leg.
  relayA.transition('offline')
  relayA.transition('online')
  await settle()
  const refreshed = await readSome(iterator, 1)
  assert.deepEqual(refreshed[0], { type: 'emit', event: 'llm/adapters-updated', args: [] }, 'the fresh serving period refreshes the catalog')
  const legA2 = relayA.streams[relayA.streams.length - 1]
  assert.ok(legA2 !== legA, 'a new leg was opened for A')
  legA2.gate.push(waterfall('w1.e3', 'ag3'))
  const [wfA3] = await readSome(iterator, 1)
  assert.equal(wfA3.eventId, VA('w1.e3'))

  await iterator.return?.(undefined)
  handle.uninstall()
})

test('MS-3 events: removing server A cancels only A\'s pending events and leaves B\'s stream running', async () => {
  const { relayA, relayB } = bothRelays()
  const pool = bothPool(relayA, relayB)
  const { gateway, localGate } = createMergeGateway()
  const { handle } = installPool(gateway, pool)
  const stream = gateway.wireTap('$events', { args: {} }, undefined, undefined, undefined, { signal: undefined })
  const iterator = (await stream)[Symbol.asyncIterator]()

  localGate.push({ type: 'ready' })
  const [ready, refresh] = await readSome(iterator, 2)
  assert.equal(ready.type, 'ready')
  assert.deepEqual(refresh, { type: 'emit', event: 'llm/adapters-updated', args: [] })
  await settle()
  const legA = relayA.streams.find((leg) => leg.namespace === '$zr')
  const legB = relayB.streams.find((leg) => leg.namespace === '$zr')
  assert.ok(legA && legB)
  legA.gate.push(waterfall('w1.e5', 'ag5'))
  legB.gate.push(waterfall('w2.e7', 'ag7'))
  await readSome(iterator, 2)

  pool.remove(`entry-${SID_A}`)
  handle.notePoolEvent()
  const [cancelA] = await readSome(iterator, 1)
  assert.deepEqual(cancelA, { type: 'cancel', eventId: VA('w1.e5') }, 'only A\'s pending event was canceled')
  assert.equal(legB.aborted, false)

  legB.gate.push(waterfall('w2.e8', 'ag8'))
  const [wfB] = await readSome(iterator, 1)
  assert.equal(wfB.eventId, VB('w2.e8'), 'B\'s pump still serves after A left')

  await iterator.return?.(undefined)
  handle.uninstall()
})

test('PAS-5: removing server A emits api-session/removed even for list-only sessions and purges A caches', async () => {
  const { relayA, relayB } = bothRelays()
  relayA.invokeValues['session/modelCatalog'] = { groups: [{ id: 'prov-a', name: 'ProvA' }], routableProviders: ['prov-a'] }
  relayB.invokeValues['session/modelCatalog'] = { groups: [{ id: 'prov-b', name: 'ProvB' }], routableProviders: ['prov-b'] }
  const pool = bothPool(relayA, relayB)
  const gateway = new FakeTypertGateway({
    rpc: {
      'session/list': { ok: true, value: { items: [], hasMore: false } },
      'session/modelCatalog': { ok: true, value: { groups: [{ id: 'local', name: 'Local' }], routableProviders: ['local'] } },
    },
  })
  const localGate = createGate(undefined)
  gateway.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
    gateway.streamCalls.push({ endpoint, payload, uplink, peer, signal: legSignal, control })
    return localGate.iterable
  }
  const { handle } = installPool(gateway, pool)

  // Seed closedSessions on both A and B via session/follow stream closure (`not-shared`).
  const drainFollow = async (vid) => {
    const it = (await gateway.wireTap('session/follow', { args: { request: { address: { kind: 'session', sessionId: vid } } } }, undefined, undefined, undefined, { signal: undefined }))[Symbol.asyncIterator]()
    const p = it.next().catch(() => {})
    await settle()
    return p
  }
  const followB = drainFollow(VB('s-closed-b'))
  await settle()
  relayB.streams[relayB.streams.length - 1].gate.throwNow(new RelayError('not-shared', 'closed', { reason: 'manual' }))
  await followB
  const followA = drainFollow(VA('s-closed-a'))
  await settle()
  relayA.streams[relayA.streams.length - 1].gate.throwNow(new RelayError('not-shared', 'closed', { reason: 'manual' }))
  await followA

  const catBefore = await gateway.rpcBridge('session/modelCatalog', { args: {} }, undefined, gateway.operatorPeer())
  assert.ok(catBefore.value.groups.some((g) => g.id === VA('prov-a')))

  // Open $events AFTER ready settles with empty initial session/list on A.
  const stream = gateway.wireTap('$events', { args: {} }, undefined, undefined, undefined, { signal: undefined })
  const iterator = (await stream)[Symbol.asyncIterator]()
  localGate.push({ type: 'ready' })
  await readSome(iterator, 2)
  await settle()

  const legA = relayA.streams.find((leg) => leg.namespace === '$zr')
  assert.ok(legA)
  legA.gate.push(waterfall('w1.p1', 'ag1'))
  await readSome(iterator, 1)

  // Discover `s-list-only` ONLY through the RPC session/list path (never announced on $events).
  relayA.invokeValues['session/list'] = {
    items: [{ sessionId: 's-list-only', updatedAt: 1, running: false, cwd: '/proj/a' }],
    hasMore: false,
  }
  await gateway.rpcBridge('session/list', { args: { _request: { filter: 'all' } } }, undefined, undefined)
  assert.deepEqual(handle.resolveRemoteFileScope('/proj/a/shot.png'), { serverId: SID_A, sessionId: 's-list-only' })

  pool.remove(`entry-${SID_A}`)
  handle.notePoolEvent()
  const postRemove = await readSome(iterator, 3)
  assert.deepEqual(postRemove[0], { type: 'cancel', eventId: VA('w1.p1') })
  const removedEvents = postRemove.slice(1).map((f) => ({ event: f.event, id: f.args?.[0] })).sort((a, b) => a.id.localeCompare(b.id))
  assert.deepEqual(removedEvents, [
    { event: 'api-session/removed', id: VA('s-closed-a') },
    { event: 'api-session/removed', id: VA('s-list-only') },
  ])

  assert.equal(handle.resolveRemoteFileScope('/proj/a/shot.png'), undefined, 'remoteSessionCwds purged for removed server')
  assert.deepEqual(
    handle.diagnostics().closedSessions.map((r) => r.sessionId),
    [VB('s-closed-b')],
    'closedSessions purged for A while B remains intact',
  )
  const catAfter = await gateway.rpcBridge('session/modelCatalog', { args: {} }, undefined, gateway.operatorPeer())
  assert.equal(catAfter.value.groups.some((g) => g.id === VA('prov-a')), false, 'serverCatalogCaches purged for A')
  assert.equal(catAfter.value.groups.some((g) => g.id === VB('prov-b')), true, 'B catalog stays intact')

  await iterator.return?.(undefined)
  handle.uninstall()
})

test('PAS-5: removing server A before local ready defers api-session/removed until after ready', async () => {
  const { relayA, relayB } = bothRelays()
  const pool = bothPool(relayA, relayB)
  const { gateway, localGate } = createMergeGateway()
  const { handle } = installPool(gateway, pool)

  // Seed a session in knownVirtualSessionsByServer via session/list before $events opens.
  relayA.invokeValues['session/list'] = {
    items: [{ sessionId: 's-early', updatedAt: 1, running: false, cwd: '/proj/early' }],
    hasMore: false,
  }
  await gateway.rpcBridge('session/list', { args: { _request: {} } }, undefined, undefined)

  const stream = gateway.wireTap('$events', { args: {} }, undefined, undefined, undefined, { signal: undefined })
  const iterator = (await stream)[Symbol.asyncIterator]()
  const firstFramePromise = iterator.next()
  await settle()

  // Remove A BEFORE localGate sends `ready`.
  pool.remove(`entry-${SID_A}`)
  handle.notePoolEvent()
  await settle()

  localGate.push({ type: 'ready' })
  const firstResult = await firstFramePromise
  const [second] = await readSome(iterator, 1)
  assert.deepEqual(firstResult.value, { type: 'ready' }, 'local ready precedes deferred api-session/removed')
  assert.deepEqual(second, { type: 'emit', event: 'api-session/removed', args: [VA('s-early')] })

  await iterator.return?.(undefined)
  handle.uninstall()
})

test('PAS-5: re-adding the same serverId preserves incremented workspaceEpochs and re-announces sessions', async () => {
  const relayA1 = createMultiRelay(SID_A)
  relayA1.invokeValues['session/list'] = { items: [{ sessionId: 's-rejoin', updatedAt: 10, running: false }], hasMore: false }
  const pool = createFakePool([makeEntry(SID_A, 'A', relayA1)])
  const gateway = new FakeTypertGateway({ rpc: { 'session/list': { ok: true, value: { items: [], hasMore: false } } } })
  let nextLocalGate = createGate(undefined)
  gateway.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
    gateway.streamCalls.push({ endpoint, payload, uplink, peer, signal: legSignal, control })
    if (endpoint === 'workspace/follow') return nextLocalGate.iterable
    return createGate(undefined).iterable
  }
  // Open one workspace/follow and one $events stream on separate controllable gates.
  const wsLocalGate = nextLocalGate
  const eventsLocalGate = createGate(undefined)
  gateway.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
    gateway.streamCalls.push({ endpoint, payload, uplink, peer, signal: legSignal, control })
    return endpoint === '$events' ? eventsLocalGate.iterable : wsLocalGate.iterable
  }
  const { handle } = installPool(gateway, pool)

  const wsIter = (await gateway.wireTap('workspace/follow', { args: {} }, undefined, undefined, undefined, { signal: undefined }))[Symbol.asyncIterator]()
  const evIter = (await gateway.wireTap('$events', { args: {} }, undefined, undefined, undefined, { signal: undefined }))[Symbol.asyncIterator]()

  wsLocalGate.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
  await readSome(wsIter, 1)
  eventsLocalGate.push({ type: 'ready' })
  await readSome(evIter, 3)
  // Drain any remaining status frame from initial sync so channel is quiet before remove.
  await settle()
  await evIter.next()

  const legWs1 = relayA1.streams.find((leg) => leg.namespace === 'workspace')
  legWs1.gate.push(workspaceBaseline('w-1', 'WS1', ['s-rejoin']))
  const wsFrames1 = await readSome(wsIter, 4)
  assert.equal(wsFrames1[0].workspace.workspaceId, VA('w-1'))

  pool.remove(`entry-${SID_A}`)
  handle.notePoolEvent()
  const wsRemove = await readSome(wsIter, 4)
  assert.deepEqual(wsRemove[0], { type: 'remove', workspaceId: VA('w-1') })
  const [evRemoved] = await readSome(evIter, 1)
  assert.deepEqual(evRemoved, { type: 'emit', event: 'api-session/removed', args: [VA('s-rejoin')] })

  // Re-add A with fresh client: workspace epoch MUST be preserved (> 0), and session re-announces cleanly.
  const relayA2 = createMultiRelay(SID_A)
  relayA2.invokeValues['session/list'] = { items: [{ sessionId: 's-rejoin', updatedAt: 10, running: false }], hasMore: false }
  pool.add(makeEntry(SID_A, 'A', relayA2))
  handle.notePoolEvent()
  await settle()

  const legWs2 = relayA2.streams.find((leg) => leg.namespace === 'workspace')
  assert.ok(legWs2)
  legWs2.gate.push(workspaceBaseline('w-1', 'WS1', ['s-rejoin']))
  const wsFrames2 = await readSome(wsIter, 4)
  assert.equal(wsFrames2[0].workspace.workspaceId, VA('#1~w-1'), 're-added server must use incremented workspaceEpochs id')

  // On $events, s-rejoin was cleared from `announced` on removal, so it re-announces via api-session/added.
  const evAfterReadd = await readSome(evIter, 3)
  const reAdded = evAfterReadd.find((f) => f.type === 'emit' && f.event === 'api-session/added')
  assert.deepEqual(reAdded?.args?.[0]?.sessionId, VA('s-rejoin'))

  await wsIter.return?.(undefined)
  await evIter.return?.(undefined)
  handle.uninstall()
})

// peer-resilience T1: a held SESSION_STREAM_HOLD endpoint bound its wait and
// its reopen to the client object captured at open time. A dead leg's pool
// swap (peer-left → unmount → peer-joined → new client under the same
// serverId) left the old client waiting on a `stopped` relay that can never
// go online again — the remote session page froze on 正在加载 until a DSH
// restart. The hold now follows `pool.getByServerId(serverId)` per iteration.

/** A manual clock for the hold's reopen backoff (the serve-again wait costs
 * one backoff step when the re-resolved client already reads online). */
function fakeClock() {
  let now = 1_700_000_000_000
  const timers = []
  return {
    now: () => now,
    random: () => 0,
    setTimeout(fn, ms) {
      const timer = { fn, at: now + ms }
      timers.push(timer)
      return timer
    },
    clearTimeout(timer) {
      const index = timers.indexOf(timer)
      if (index >= 0) timers.splice(index, 1)
    },
    advance(ms) {
      now += ms
      const due = timers.filter((t) => t.at <= now).sort((a, b) => a.at - b.at)
      for (const timer of due) {
        const index = timers.indexOf(timer)
        if (index >= 0) {
          timers.splice(index, 1)
          timer.fn()
        }
      }
    },
    get pending() { return timers.length },
  }
}

/** Drive the hold's serve-again path to completion: keep settling until the
 * generator arms its backoff timer, fire it, repeat — the generator's
 * re-entry into waitServeAgain spans many microtask turns (IteratorClose on
 * the dead gate + async-generator queue draining), so a fixed settle count
 * races it. `done` marks success: either a stream leg appears on `watchRelay`
 * or nothing more can arm. */
async function driveRecovery(clock, watchRelay) {
  for (let i = 0; i < 40; i += 1) {
    if (watchRelay !== undefined && watchRelay.streams.length > 0) return
    if (clock.pending > 0) clock.advance(10_000)
    await settle()
  }
}

/** A pending `next()` promise that must NOT settle within `ms` — used where
 * the hold is supposed to keep the UI stream open and silent. */
async function expectSilent(pending, ms = 80) {
  let timer
  const raced = await Promise.race([
    pending.then(() => 'settled'),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve('pending'), ms)
    }),
  ]).finally(() => clearTimeout(timer))
  assert.equal(raced, 'pending', 'the held stream must stay open and silent')
}

test('peer-resilience: a held session/follow whose pool entry swaps to a NEW client reopens on the new one (first frame still owed)', async () => {
  const relayA1 = createMultiRelay(SID_A)
  const pool = createFakePool([makeEntry(SID_A, 'A', relayA1)])
  const gateway = new FakeTypertGateway()
  const clock = fakeClock()
  const { handle } = installPool(gateway, pool, { clock })
  const iterable = gateway.wireTap(
    'session/follow',
    { args: { request: { address: { kind: 'session', sessionId: VA('s1') } } } },
    undefined, undefined, undefined, { signal: undefined },
  )
  const iterator = (await iterable)[Symbol.asyncIterator]()
  const pending = iterator.next()
  await settle()
  assert.equal(relayA1.streams.length, 1, 'the leg opened on A1')

  relayA1.transition('offline')
  relayA1.streams[0].gate.throwNow(new RelayError('offline', 'transport died'))
  await settle()
  const relayA2 = createMultiRelay(SID_A)
  pool.remove(`entry-${SID_A}`)
  pool.add(makeEntry(SID_A, 'A', relayA2))
  handle.notePoolEvent()
  await settle()
  await driveRecovery(clock, relayA2)

  const legA2 = relayA2.streams.find((leg) => leg.namespace === 'session' && leg.method === 'follow')
  assert.ok(legA2, 'the hold reopened on the NEW client')
  assert.equal(relayA1.streams.length, 1, 'the dead client never saw another openStream')
  legA2.gate.push({ type: 'snapshot', header: { id: 's1' } })
  const result = await pending
  assert.equal(result.done, false)
  assert.equal(result.value.header.id, VA('s1'), 'the snapshot arrived virtualized through the new leg')

  await iterator.return?.(undefined)
  handle.uninstall()
})

test('peer-resilience: a held session/follow past its first frame ends cleanly once the new client serves', async () => {
  const relayA1 = createMultiRelay(SID_A)
  const pool = createFakePool([makeEntry(SID_A, 'A', relayA1)])
  const gateway = new FakeTypertGateway()
  const clock = fakeClock()
  const { handle } = installPool(gateway, pool, { clock })
  const iterable = gateway.wireTap(
    'session/follow',
    { args: { request: { address: { kind: 'session', sessionId: VA('s1') } } } },
    undefined, undefined, undefined, { signal: undefined },
  )
  const iterator = (await iterable)[Symbol.asyncIterator]()
  const pending = iterator.next()
  await settle()
  relayA1.streams[0].gate.push({ type: 'snapshot', header: { id: 's1' } })
  const first = await pending
  assert.equal(first.value.header.id, VA('s1'))

  relayA1.transition('offline')
  relayA1.streams[0].gate.throwNow(new RelayError('offline', 'transport died'))
  await settle()
  const relayA2 = createMultiRelay(SID_A)
  pool.remove(`entry-${SID_A}`)
  pool.add(makeEntry(SID_A, 'A', relayA2))
  handle.notePoolEvent()
  // Serve-again runs the backoff inside the generator, which resumes over
  // many turns; drive it until the clean end lands (no new leg to watch).
  const donePump = (async () => { for (let i = 0; i < 40; i += 1) { if (clock.pending > 0) clock.advance(10_000); await settle() } })()
  const done = await Promise.race([iterator.next(), donePump.then(() => ({ timedOut: true }))])
  if (done.timedOut === true) throw new Error('held stream never ended after the pool swap')

  // The accepted-generation clean end: the UI retries on a carrier failure,
  // and ITS reopen goes through validate → the new client.
  assert.equal(done.done, true, 'the delivered generation ends cleanly on recovery')
  assert.equal(relayA1.streams.length, 1, 'the dead client never saw another openStream')

  handle.uninstall()
})

test('peer-resilience: a held session/follow outlives a pool entry ABSENCE and resumes on the re-added client', async () => {
  const relayA1 = createMultiRelay(SID_A)
  const pool = createFakePool([makeEntry(SID_A, 'A', relayA1)])
  const gateway = new FakeTypertGateway()
  const clock = fakeClock()
  const { handle } = installPool(gateway, pool, { clock })
  const iterable = gateway.wireTap(
    'session/follow',
    { args: { request: { address: { kind: 'session', sessionId: VA('s1') } } } },
    undefined, undefined, undefined, { signal: undefined },
  )
  const iterator = (await iterable)[Symbol.asyncIterator]()
  const pending = iterator.next()
  await settle()

  relayA1.transition('offline')
  relayA1.streams[0].gate.throwNow(new RelayError('offline', 'transport died'))
  await settle()
  // The server is gone from the pool entirely for a while — the hold must
  // neither end nor error, just wait.
  pool.remove(`entry-${SID_A}`)
  handle.notePoolEvent()
  await settle()
  await expectSilent(pending)

  const relayA2 = createMultiRelay(SID_A)
  pool.add(makeEntry(SID_A, 'A', relayA2))
  handle.notePoolEvent()
  await settle()
  await driveRecovery(clock, relayA2)
  const legA2 = relayA2.streams[0]
  assert.ok(legA2, 'the re-added client received the reopen')
  legA2.gate.push({ type: 'snapshot', header: { id: 's1' } })
  const result = await pending
  assert.equal(result.value.header.id, VA('s1'))

  await iterator.return?.(undefined)
  handle.uninstall()
})

test('peer-resilience: an aborted held wait releases BOTH subscriptions and never reopens', async () => {
  const relayA1 = createMultiRelay(SID_A)
  // Count live state listeners on the old client — install adds one
  // (catalog watcher) in pool mode, the hold adds one more while waiting.
  let liveSubs = 0
  const realSubscribe = relayA1.subscribe.bind(relayA1)
  relayA1.subscribe = (listener) => {
    liveSubs += 1
    const off = realSubscribe(listener)
    return () => { liveSubs -= 1; off() }
  }
  const pool = createFakePool([makeEntry(SID_A, 'A', relayA1)])
  const gateway = new FakeTypertGateway()
  const { handle } = installPool(gateway, pool)
  const installSubs = liveSubs

  const controller = new AbortController()
  const iterable = gateway.wireTap(
    'session/follow',
    { args: { request: { address: { kind: 'session', sessionId: VA('s1') } } } },
    undefined, undefined, undefined, { signal: controller.signal },
  )
  const iterator = (await iterable)[Symbol.asyncIterator]()
  const pending = iterator.next()
  await settle()

  relayA1.transition('offline')
  relayA1.streams[0].gate.throwNow(new RelayError('offline', 'transport died'))
  await settle()
  assert.equal(liveSubs, installSubs + 1, 'the hold parked one listener on the old client')

  // The page closes while the serverId is gone from the pool entirely.
  pool.remove(`entry-${SID_A}`)
  handle.notePoolEvent()
  await settle()
  await expectSilent(pending)
  controller.abort()
  const result = await pending
  assert.equal(result.done, true, 'abort ends the held wait')
  // The catalog watcher's own listener leaves with the entry (the rescan
  // unsubscribes it) — post-abort the count is one below the install baseline.
  assert.equal(liveSubs, installSubs - 1, 'the state listener was released on abort')

  // The pool watch was released too: re-adding a fresh client must not wake
  // anything — no new openStream, no pending work.
  const relayA2 = createMultiRelay(SID_A)
  pool.add(makeEntry(SID_A, 'A', relayA2))
  handle.notePoolEvent()
  await settle()
  assert.equal(relayA2.streams.length, 0, 'no waiter leaked to the new client')

  handle.uninstall()
})

test('T5 e2e: real relay server + client auto-prewarms cold-safely, upgrades to visited on open, and preempts on foreground RPC', async (t) => {
  const cleanup = createCleanupStack(t)
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-zen-remote-t5-e2e-'))
  cleanup.rmTempDir(home)
  const secret = 'a1b2c3d4'.repeat(8)
  const store = createShareStore({ file: path.join(home, 'shares.json'), idleHours: 48 })
  store.share('s-pre')
  store.share('s-two')
  const serverId = loadServerId(home)

  let nextCount = 0
  let returnCount = 0
  let promoteCalled = false
  let holdSecondSnapshot = null
  const makeRec = (seq, type = 'message') => ({ type: 'event', event: { seq, type, data: { text: `m-${seq}` } } })

  const handler = createRelayHandler({
    secret,
    store,
    serverInfo: { serverId, serverName: () => 'SrvA', dshVersion: '0.2.1', fingerprints: {} },
    gateway: {
      invoke: async (call) => {
        if (call.namespace === 'session' && call.method === 'list') {
          return {
            items: [
              { sessionId: 's-pre', updatedAt: '2026-11-17T10:00:00Z', running: false },
              { sessionId: 's-two', updatedAt: '2026-11-17T09:00:00Z', running: false },
            ],
            hasMore: false,
          }
        }
        if (call.namespace === 'session' && call.method === 'modelCatalog') {
          return { providers: {}, default: undefined }
        }
        if (call.namespace === 'session' && call.method === 'page') {
          return { records: [], hasMore: false }
        }
        return {}
      },
      stream: async (call) => {
        if (call.namespace === 'session' && call.method === 'follow') {
          const id = call.args?.request?.address?.sessionId
          return {
            [Symbol.asyncIterator]() {
              let pulled = 0
              return {
                async next() {
                  nextCount += 1
                  pulled += 1
                  if (id === 's-two' && pulled === 1 && holdSecondSnapshot !== null) {
                    await holdSecondSnapshot.promise
                  }
                  if (pulled === 1) {
                    return {
                      done: false,
                      value: {
                        type: 'snapshot',
                        header: { id },
                        cursor: 2,
                        records: [makeRec(0, 'turn/start'), makeRec(1), makeRec(2)],
                        hasMore: false,
                        projections: { asOfSeq: 2, values: {} },
                        assistantStream: { revision: 0 },
                      },
                    }
                  }
                  promoteCalled = true
                  await new Promise((resolve) => {
                    if (call.signal?.aborted) resolve()
                    else call.signal?.addEventListener('abort', resolve, { once: true })
                  })
                  return { done: true, value: undefined }
                },
                async return() {
                  returnCount += 1
                  return { done: true, value: undefined }
                },
              }
            },
          }
        }
        return (async function* () {})()
      },
    },
  })

  const srv = http.createServer((req, res) => {
    req.headers['x-zen-remote-secret'] = secret
    req.headers['x-zen-remote-via'] = 'gateway'
    req.headers['x-zen-remote-role'] = 'desktop-client'
    req.headers['x-zen-remote-device'] = 'dev-t5'
    handler(req, res).catch(() => { try { res.destroy() } catch { /* ignore */ } })
  })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  cleanup.add(() => new Promise((resolve) => { srv.closeAllConnections(); srv.close(resolve) }))
  const port = srv.address().port

  const client = createRelayClient({
    getServerUrl: () => `http://127.0.0.1:${port}`,
    getToken: () => 'tok',
    infoRefreshMs: 0,
  })
  cleanup.add(() => client.stop())
  await client.connect()

  let releaseTwo
  holdSecondSnapshot = { promise: new Promise((resolve) => { releaseTwo = resolve }) }
  let abortedPrewarmCount = 0
  const origFetchSnap = client.fetchSessionSnapshot.bind(client)
  client.fetchSessionSnapshot = (req, signal) => {
    signal?.addEventListener('abort', () => { abortedPrewarmCount += 1 }, { once: true })
    return origFetchSnap(req, signal)
  }

  const pool = createFakePool([{
    entryId: `entry-${serverId}`,
    serverId,
    displayName: 'SrvA',
    client,
  }])
  const gateway = new FakeTypertGateway()
  const handle = installIntercept({
    raw: gateway,
    pool,
    prewarm: { proactiveListDelayMs: 20, idleDelayMs: 30 },
  })
  cleanup.add(() => handle.uninstall())

  const deadline = Date.now() + 2000
  while (handle.historyCacheStats().prewarmedCount < 1) {
    if (Date.now() > deadline) throw new Error('timed out waiting for s-prewarm')
    await new Promise((r) => setTimeout(r, 10))
  }
  assert.equal(handler.viewerCount('s-pre'), 0, 'prewarm leaves viewerCount at 0')
  assert.equal(promoteCalled, false, 'prewarm never calls second next() / promote')
  assert.ok(returnCount >= 1)

  const pageRes = await gateway.rpcBridge(
    'session/page',
    { args: { request: { address: { kind: 'session', sessionId: toVirtual(serverId, 's-pre') } } } },
    undefined,
    gateway.operatorPeer(),
  )
  assert.equal(pageRes.ok, true)
  assert.equal(abortedPrewarmCount >= 1, true, 'foreground RPC aborted in-flight prewarm')

  releaseTwo()
  const deadline2 = Date.now() + 2000
  while (handle.historyCacheStats().prewarmedCount < 2) {
    if (Date.now() > deadline2) throw new Error('timed out waiting for s-two prewarm after idle')
    await new Promise((r) => setTimeout(r, 10))
  }

  const ac = new AbortController()
  const iter = (await gateway.wireTap(
    'session/follow',
    { args: { request: { address: { kind: 'session', sessionId: toVirtual(serverId, 's-pre') }, assistantStream: true } } },
    undefined,
    gateway.operatorPeer(),
    ac.signal,
    { signal: ac.signal },
  ))[Symbol.asyncIterator]()
  const opened = await iter.next()
  assert.equal(opened.value.type, 'snapshot')
  assert.equal(opened.value.cursor, 2)
  assert.equal(handle.historyCacheStats().visitedCount, 1)
  ac.abort()
  await iter.return?.()
})

async function readUntil(iterator, predicate, maxFrames = 12, ms = 2000) {
  const seen = []
  for (let i = 0; i < maxFrames; i += 1) {
    const [frame] = await readSome(iterator, 1, ms)
    seen.push(frame)
    if (predicate(frame)) return seen
  }
  throw new Error(`did not observe matching frame within ${maxFrames} frames: ${JSON.stringify(seen)}`)
}

test('peer transient offline -> online keeps session alive without api-session/removed, recovers follow & prompt', async (t) => {
  const relayA1 = createMultiRelay(SID_A)
  relayA1.invokeValues['session/list'] = {
    items: [{ sessionId: 's1', updatedAt: 100, running: false }],
    hasMore: false,
  }
  const pool = createFakePool([makeEntry(SID_A, 'NodeA', relayA1)])
  const wsLocalGate = createGate(undefined)
  const evLocalGate = createGate(undefined)
  const gateway = new FakeTypertGateway({
    rpc: { 'session/list': { ok: true, value: { items: [], hasMore: false } } },
  })
  gateway.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
    gateway.streamCalls.push({ endpoint, payload, uplink, peer, signal: legSignal, control })
    return endpoint === '$events' ? evLocalGate.iterable : wsLocalGate.iterable
  }
  const clock = fakeClock()
  const { handle } = installPool(gateway, pool, { clock })
  t.after(() => handle.uninstall())

  const wsAc = new AbortController()
  const evAc = new AbortController()
  const wsIter = (await gateway.wireTap('workspace/follow', { args: {} }, undefined, undefined, wsAc.signal, { signal: wsAc.signal }))[Symbol.asyncIterator]()
  const evIter = (await gateway.wireTap('$events', { args: {} }, undefined, undefined, evAc.signal, { signal: evAc.signal }))[Symbol.asyncIterator]()
  t.after(async () => {
    wsAc.abort()
    evAc.abort()
    await wsIter.return?.()
    await evIter.return?.()
  })

  wsLocalGate.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
  await readSome(wsIter, 1)
  evLocalGate.push({ type: 'ready' })
  await readUntil(evIter, (f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VA('s1'))
  await settle()

  const legWs1 = relayA1.streams.find((leg) => leg.namespace === 'workspace')
  legWs1.gate.push({
    type: 'baseline',
    value: {
      items: [{ workspaceId: 'w1', title: 'Repo', sessionIds: ['s1'] }],
      orderIds: ['w1'],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  })
  const wsUp = await readSome(wsIter, 4)
  assert.equal(wsUp[0].workspace.workspaceId, VA('w1'))
  assert.equal(wsUp[0].workspace.title, 'NodeA · Repo')

  // Mark session running via $zr/events status event and populate history cache by following s1.
  const legEv1 = relayA1.streams.find((leg) => leg.namespace === '$zr')
  legEv1.gate.push({ type: 'emit', event: 'api-session/status', args: ['s1', true] })
  const [statusTrue] = await readSome(evIter, 1)
  assert.deepEqual(statusTrue, { type: 'emit', event: 'api-session/status', args: [VA('s1'), true] })

  const followCtrl = new AbortController()
  const followIter = (await gateway.wireTap(
    'session/follow',
    { args: { request: { address: { kind: 'session', sessionId: VA('s1') }, assistantStream: true } } },
    undefined, undefined, followCtrl.signal, { signal: followCtrl.signal },
  ))[Symbol.asyncIterator]()
  await settle()
  const liveFollow1 = relayA1.streams.find((leg) => leg.namespace === 'session' && leg.method === 'follow')
  liveFollow1.gate.push({
    type: 'snapshot',
    header: { id: 's1' },
    cursor: 1,
    records: [{ event: { seq: 0, type: 'turn/start' } }, { event: { seq: 1, type: 'user/message' } }],
    hasMore: false,
    projections: { asOfSeq: 1, values: {} },
    assistantStream: { revision: 0 },
  })
  const firstSnap = await followIter.next()
  assert.equal(firstSnap.value.header.id, VA('s1'))
  // Simulate DSH closing previous follow stream while peer goes offline.
  followCtrl.abort()
  await followIter.return?.()

  // Simulate peer transient offline (`virtual-offline`).
  pool.remove(`entry-${SID_A}`)
  handle.notePoolEvent({ transientOfflineServerId: SID_A })
  await settle()

  const [evOfflineStatus] = await readSome(evIter, 1)
  assert.deepEqual(evOfflineStatus, { type: 'emit', event: 'api-session/status', args: [VA('s1'), false] }, 'running flips to false without api-session/removed')
  const wsOfflineFrames = await readSome(wsIter, 4)
  assert.equal(wsOfflineFrames[0].type, 'upsert')
  assert.equal(wsOfflineFrames[0].workspace.workspaceId, VA('w1'))
  assert.equal(wsOfflineFrames[0].workspace.title, 'NodeA · Repo（离线）')
  assert.equal(wsOfflineFrames[1].type, 'order')
  assert.ok(wsOfflineFrames[1].workspaceIds.includes(VA('w1')), 'offline workspace stays in canonical order frame')

  // Opening session/follow while peer is transiently offline serves cached snapshot read-only.
  const offlineFollowIter = (await gateway.wireTap(
    'session/follow',
    { args: { request: { address: { kind: 'session', sessionId: VA('s1') }, assistantStream: true } } },
    undefined, undefined, undefined, { signal: undefined },
  ))[Symbol.asyncIterator]()
  const cachedSnap = await offlineFollowIter.next()
  assert.equal(cachedSnap.done, false)
  assert.equal(cachedSnap.value.header.id, VA('s1'))
  const endPromise = offlineFollowIter.next()

  // Re-add peer online (`peer-joined`).
  const relayA2 = createMultiRelay(SID_A)
  pool.add(makeEntry(SID_A, 'NodeA', relayA2))
  handle.notePoolEvent()
  await settle()

  const wsOnlineFrames = await readSome(wsIter, 4)
  assert.equal(wsOnlineFrames[0].type, 'upsert')
  assert.equal(wsOnlineFrames[0].workspace.workspaceId, VA('w1'), 'workspaceEpochs must NOT bump on transient recovery')
  assert.equal(wsOnlineFrames[0].workspace.title, 'NodeA · Repo')

  // Held offline follow ends cleanly once recovered so DSH re-opens live stream, and prompt RPC works immediately.
  for (let i = 0; i < 10 && clock.pending > 0; i += 1) {
    clock.advance(1_000)
    await settle()
  }
  const endResult = await endPromise
  assert.equal(endResult.done, true)

  const promptRes = await gateway.rpcBridge(
    'session/prompt',
    { args: { request: { sessionId: VA('s1'), mode: 'queue', content: [{ type: 'text', text: 'hi' }] } } },
    undefined,
    gateway.operatorPeer(),
  )
  assert.equal(promptRes.ok, true)
  assert.equal(relayA2.invokes.some((i) => i.namespace === 'session' && i.method === 'prompt' && i.args?.request?.sessionId === 's1'), true)

  // Verify no api-session/removed was ever emitted on $events across offline -> online recovery.
  evLocalGate.push({ type: 'sentinel' })
  const trailing = await readUntil(evIter, (f) => f.type === 'sentinel')
  assert.equal(trailing.some((f) => f.event === 'api-session/removed'), false, 'transient offline must never emit api-session/removed')
})

test('R4: virtual-offline serves cached session/events and session/page while refusing closed sessions', async () => {
  const relayA1 = createMultiRelay(SID_A)
  const pagePayload = {
    records: [{ type: 'event', event: { type: 'user/message', seq: 1, time: 1700000000000, data: { text: 'cached' } } }],
    hasMore: false,
    cursor: 10,
  }
  relayA1.invokeValues['session/events'] = pagePayload
  const pool = createFakePool([makeEntry(SID_A, 'NodeA', relayA1)])
  const gateway = new FakeTypertGateway()
  const historyCache = createSessionHistoryCache()
  const handle = installIntercept({ raw: gateway, pool, historyCache })

  const pageArgs = {
    request: {
      address: { kind: 'session', sessionId: VA('s-cache') },
      beforeSeq: 5,
      throughSeq: 10,
      maxMessages: 20,
    },
  }
  const onlineRes = await gateway.rpcBridge('session/events', { args: pageArgs }, undefined, gateway.operatorPeer())
  assert.equal(onlineRes.ok, true)
  assert.deepEqual(onlineRes.value, pagePayload)

  // Peer enters virtual-offline (removed from pool, tracked as transient offline)
  pool.remove(`entry-${SID_A}`)
  handle.notePoolEvent({ transientOfflineServerId: SID_A })

  const offlineEvents = await gateway.rpcBridge('session/events', { args: pageArgs }, undefined, gateway.operatorPeer())
  assert.equal(offlineEvents.ok, true)
  assert.deepEqual(offlineEvents.value, pagePayload)
  const offlinePage = await gateway.rpcBridge('session/page', { args: pageArgs }, undefined, gateway.operatorPeer())
  assert.equal(offlinePage.ok, true)
  assert.deepEqual(offlinePage.value, pagePayload)

  // Different uncached throughSeq still fails remote-offline
  const uncachedRes = await gateway.rpcBridge(
    'session/page',
    { args: { request: { ...pageArgs.request, throughSeq: 15 } } },
    undefined,
    gateway.operatorPeer(),
  )
  assert.equal(uncachedRes.ok, false)
  assert.equal(uncachedRes.error.code, 'remote-offline')

  // Closing/revoking the session while online clears cache and blocks virtual-offline hit
  const relayA2 = createMultiRelay(SID_A)
  pool.add(makeEntry(SID_A, 'NodeA', relayA2))
  handle.notePoolEvent()
  relayA2.invokeThrow = new RelayError('not-shared', 'revoked', undefined, 'manual')
  const revoked = await gateway.rpcBridge('session/rename', { args: { request: { sessionId: VA('s-cache'), title: 'x' } } }, undefined, gateway.operatorPeer())
  assert.equal(revoked.ok, false)
  assert.equal(revoked.error.code, 'not-shared')

  pool.remove(`entry-${SID_A}`)
  handle.notePoolEvent({ transientOfflineServerId: SID_A })
  const afterRevokeOffline = await gateway.rpcBridge('session/events', { args: pageArgs }, undefined, gateway.operatorPeer())
  assert.equal(afterRevokeOffline.ok, false)
  assert.equal(afterRevokeOffline.error.code, 'remote-offline')
  handle.uninstall()
})

test('T1: mixed parent/child subagent addresses enforce invalidation epochs and closedSessions across both sides', async () => {
  for (const mode of ['parent-virtual', 'child-virtual']) {
    const relayA = createMultiRelay(SID_A)
    const pendingPages = []
    relayA.invoke = (namespace, method) => {
      if (namespace === 'session' && method === 'events') {
        return new Promise((resolve) => { pendingPages.push({ resolve }) })
      }
      return Promise.resolve(undefined)
    }
    let failFollow
    relayA.openStream = (_ns, _m, _args, signal) => ({
      [Symbol.asyncIterator]() {
        let sent = false
        return {
          next() {
            if (!sent) {
              sent = true
              return Promise.resolve({
                value: { type: 'snapshot', cursor: 1, records: [], hasMore: false, header: { id: mode === 'parent-virtual' ? 'child-1' : 'parent-1', cwd: '/srv' } },
                done: false,
              })
            }
            return new Promise((resolve, reject) => {
              failFollow = reject
              if (signal?.aborted) resolve({ value: undefined, done: true })
              else signal?.addEventListener('abort', () => resolve({ value: undefined, done: true }), { once: true })
            })
          },
        }
      },
    })
    const pool = createFakePool([makeEntry(SID_A, 'NodeA', relayA)])
    const gateway = new FakeTypertGateway()
    const handle = installIntercept({ raw: gateway, pool })

    const unvirtualizedVirtualId = mode === 'parent-virtual' ? VA('child-1') : VA('parent-1')
    const ac = new AbortController()
    const followDone = (async () => {
      try {
        for await (const _f of await gateway.wireTap(
          'session/follow',
          { args: { request: { address: { kind: 'session', sessionId: unvirtualizedVirtualId } } } },
          undefined, undefined, ac.signal, { signal: ac.signal },
        )) {}
      } catch {}
    })()

    const mixedAddress = mode === 'parent-virtual'
      ? { kind: 'subagent', parentSessionId: VA('parent-1'), childSessionId: 'child-1', mode: 'continuable' }
      : { kind: 'subagent', parentSessionId: 'parent-1', childSessionId: VA('child-1'), mode: 'continuable' }
    const mixedArgs = { request: { address: mixedAddress, beforeSeq: 5, throughSeq: 10, maxMessages: 20 } }
    const inFlight = gateway.rpcBridge('session/events', { args: mixedArgs }, undefined, gateway.operatorPeer())
    await waitFor(() => pendingPages.length >= 1 && failFollow !== undefined, { timeoutMs: 2000, intervalMs: 5, label: `${mode}: in-flight session/events and session/follow registered` })

    // Unshare the side that was sent raw (unvirtualized) in the subagent address
    failFollow(new RelayError('unshared', 'gone', undefined, 'manual'))
    await waitFor(() => handle.diagnostics().closedSessions.length > 0, { timeoutMs: 2000, intervalMs: 5, label: `${mode}: unshared session recorded in closedSessions` })

    pendingPages[0].resolve({
      records: [{ type: 'event', event: { type: 'user/message', seq: 1, time: 1700000000000, data: { text: 'late' } } }],
      hasMore: false,
      cursor: 10,
    })
    await inFlight
    assert.equal(handle.historyCacheStats().pageCount, 0, `${mode}: late page must not populate cache`)
    assert.deepEqual(handle.diagnostics().closedSessions, [{ sessionId: unvirtualizedVirtualId, reason: 'manual' }])

    // Even querying with both sides virtualized while virtual-offline must not return stale data or clear closedSessions
    pool.remove(`entry-${SID_A}`)
    handle.notePoolEvent({ transientOfflineServerId: SID_A })
    const doubleVirtualArgs = {
      request: {
        address: { kind: 'subagent', parentSessionId: VA('parent-1'), childSessionId: VA('child-1'), mode: 'continuable' },
        beforeSeq: 5, throughSeq: 10, maxMessages: 20,
      },
    }
    const offlineHit = await gateway.rpcBridge('session/page', { args: doubleVirtualArgs }, undefined, gateway.operatorPeer())
    assert.equal(offlineHit.ok, false)
    assert.equal(offlineHit.error.code, 'remote-offline')
    assert.deepEqual(handle.diagnostics().closedSessions, [{ sessionId: unvirtualizedVirtualId, reason: 'manual' }])

    // P2-1 / P2-3: re-share and succeed with a new page (throughSeq=16) via mixed address;
    // the raw-side closure must be cleared so repeat read hits cache (0 extra RPC) and virtual-offline serves cursor 16.
    const relayA2 = createMultiRelay(SID_A)
    let pageCalls = 0
    relayA2.invoke = (namespace, method) => {
      if (namespace === 'session' && method === 'events') {
        pageCalls += 1
        return Promise.resolve({
          records: [{ type: 'event', event: { type: 'user/message', seq: 16, time: 1700000016000, data: { text: 'reshared' } } }],
          hasMore: false,
          cursor: 16,
        })
      }
      return Promise.resolve(undefined)
    }
    pool.add(makeEntry(SID_A, 'NodeA', relayA2))
    handle.notePoolEvent()
    const freshMixedArgs = { request: { address: mixedAddress, beforeSeq: 5, throughSeq: 16, maxMessages: 20 } }
    const freshRes = await gateway.rpcBridge('session/events', { args: freshMixedArgs }, undefined, gateway.operatorPeer())
    assert.equal(freshRes.ok, true)
    assert.equal(freshRes.value.cursor, 16)
    assert.equal(pageCalls, 1)
    assert.deepEqual(handle.diagnostics().closedSessions, [], `${mode}: successful fetch clears closure on raw side too`)

    // Repeat read hits cache with zero extra RPC
    const repeatRes = await gateway.rpcBridge('session/events', { args: freshMixedArgs }, undefined, gateway.operatorPeer())
    assert.equal(repeatRes.ok, true)
    assert.equal(repeatRes.value.cursor, 16)
    assert.equal(pageCalls, 1, `${mode}: repeat read must hit cache after re-share`)

    // virtual-offline serves cursor 16 cleanly
    pool.remove(`entry-${SID_A}`)
    handle.notePoolEvent({ transientOfflineServerId: SID_A })
    const offlineFresh = await gateway.rpcBridge('session/page', { args: freshMixedArgs }, undefined, gateway.operatorPeer())
    assert.equal(offlineFresh.ok, true)
    assert.equal(offlineFresh.value.cursor, 16)

    ac.abort()
    await followDone
    handle.uninstall()
  }
})

test('T3: whole-server revoked invalidates in-flight session/events so it cannot repopulate cache for virtual-offline', async () => {
  const relayA = createMultiRelay(SID_A)
  const pendingPages = []
  relayA.invoke = (namespace, method) => {
    if (namespace === 'session' && method === 'events') {
      return new Promise((resolve) => { pendingPages.push({ resolve }) })
    }
    return Promise.resolve(undefined)
  }
  const pool = createFakePool([makeEntry(SID_A, 'NodeA', relayA)])
  const gateway = new FakeTypertGateway()
  const handle = installIntercept({ raw: gateway, pool })

  const pageArgs = { request: { address: { kind: 'session', sessionId: VA('s-rev') }, beforeSeq: 5, throughSeq: 10, maxMessages: 20 } }
  const inFlight = gateway.rpcBridge('session/events', { args: pageArgs }, undefined, gateway.operatorPeer())
  await waitFor(() => pendingPages.length >= 1, { timeoutMs: 2000, intervalMs: 5, label: 'in-flight session/events captured before server revocation' })

  relayA.transition('revoked')
  pendingPages[0].resolve({
    records: [{ type: 'event', event: { type: 'user/message', seq: 1, time: 1700000000000, data: { text: 'stale-srv' } } }],
    hasMore: false,
    cursor: 10,
  })
  await inFlight
  assert.equal(handle.historyCacheStats().pageCount, 0, 'revoked server must drop late in-flight page')

  pool.remove(`entry-${SID_A}`)
  handle.notePoolEvent({ transientOfflineServerId: SID_A })
  const offlineRes = await gateway.rpcBridge('session/page', { args: pageArgs }, undefined, gateway.operatorPeer())
  assert.equal(offlineRes.ok, false)
  assert.equal(offlineRes.error.code, 'remote-offline')
  handle.uninstall()
})

test('T5: virtual-offline rejects invalid maxMessages and turnWindow params instead of hitting default cached page', async () => {
  const relayA = createMultiRelay(SID_A)
  const pagePayload = {
    records: [{ type: 'event', event: { type: 'user/message', seq: 1, time: 1700000000000, data: { text: 'default' } } }],
    hasMore: false,
    cursor: 10,
  }
  relayA.invokeValues['session/events'] = pagePayload
  const pool = createFakePool([makeEntry(SID_A, 'NodeA', relayA)])
  const gateway = new FakeTypertGateway()
  const handle = installIntercept({ raw: gateway, pool })

  const defaultArgs = { request: { address: { kind: 'session', sessionId: VA('s-val') }, beforeSeq: 5, throughSeq: 10 } }
  const onlineRes = await gateway.rpcBridge('session/events', { args: defaultArgs }, undefined, gateway.operatorPeer())
  assert.equal(onlineRes.ok, true)

  // Warm a valid turnWindow cache entry so extra-key rejection is proven non-vacuously
  const validTurnWindowArgs = {
    request: { ...defaultArgs.request, turnWindow: { minMessages: 5, minTurns: 1 } },
  }
  const twOnlineRes = await gateway.rpcBridge('session/events', { args: validTurnWindowArgs }, undefined, gateway.operatorPeer())
  assert.equal(twOnlineRes.ok, true)

  // Outer invalid arg alongside `request` must miss warm cache while online (P2-2)
  const callsBeforeOuter = relayA.invokes.filter((i) => i.namespace === 'session' && (i.method === 'events' || i.method === 'page')).length
  const outerInvalidOnline = await gateway.rpcBridge(
    'session/events',
    { args: { request: defaultArgs.request, maxMessages: 1.5 } },
    undefined,
    gateway.operatorPeer(),
  )
  assert.equal(outerInvalidOnline.ok, true) // fake relay echoes staged pagePayload; verify RPC actually went out
  const callsAfterOuter = relayA.invokes.filter((i) => i.namespace === 'session' && (i.method === 'events' || i.method === 'page')).length
  assert.equal(callsAfterOuter, callsBeforeOuter + 1, 'outer unknown key must bypass warm cache')

  pool.remove(`entry-${SID_A}`)
  handle.notePoolEvent({ transientOfflineServerId: SID_A })

  // Valid default args and valid turnWindow still hit cache
  const validOffline = await gateway.rpcBridge('session/page', { args: defaultArgs }, undefined, gateway.operatorPeer())
  assert.equal(validOffline.ok, true)
  const validTwOffline = await gateway.rpcBridge('session/page', { args: validTurnWindowArgs }, undefined, gateway.operatorPeer())
  assert.equal(validTwOffline.ok, true)

  // Invalid window parameters and unknown keys (inner or outer) must never fall back to cached pages
  for (const badArgs of [
    { request: { ...defaultArgs.request, maxMessages: 1.5 } },
    { request: { ...defaultArgs.request, maxMessages: '50' } },
    { request: { ...defaultArgs.request, maxMessages: 0 } },
    { request: { ...defaultArgs.request, turnWindow: {} } },
    { request: { ...defaultArgs.request, turnWindow: { minMessages: 51, minTurns: 1 } } },
    { request: { ...defaultArgs.request, turnWindow: { minMessages: 5, minTurns: 1, extra: 1 } } },
    { request: { ...defaultArgs.request, unknownField: true } },
    { request: defaultArgs.request, maxMessages: 1.5 },
  ]) {
    const res = await gateway.rpcBridge('session/page', { args: badArgs }, undefined, gateway.operatorPeer())
    assert.equal(res.ok, false, JSON.stringify(badArgs))
    assert.equal(res.error.code, 'remote-offline', JSON.stringify(badArgs))
  }
  handle.uninstall()
})

test('peer transient offline -> permanent removedServerId emits api-session/removed and bumps workspaceEpochs', async (t) => {
  const relayA1 = createMultiRelay(SID_A)
  relayA1.invokeValues['session/list'] = {
    items: [{ sessionId: 's-perm', updatedAt: 10, running: false }],
    hasMore: false,
  }
  const pool = createFakePool([makeEntry(SID_A, 'NodeA', relayA1)])
  const wsLocalGate = createGate(undefined)
  const evLocalGate = createGate(undefined)
  const gateway = new FakeTypertGateway({
    rpc: { 'session/list': { ok: true, value: { items: [], hasMore: false } } },
  })
  gateway.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
    gateway.streamCalls.push({ endpoint, payload, uplink, peer, signal: legSignal, control })
    return endpoint === '$events' ? evLocalGate.iterable : wsLocalGate.iterable
  }
  const { handle } = installPool(gateway, pool)
  t.after(() => handle.uninstall())

  const wsAc = new AbortController()
  const evAc = new AbortController()
  const wsIter = (await gateway.wireTap('workspace/follow', { args: {} }, undefined, undefined, wsAc.signal, { signal: wsAc.signal }))[Symbol.asyncIterator]()
  const evIter = (await gateway.wireTap('$events', { args: {} }, undefined, undefined, evAc.signal, { signal: evAc.signal }))[Symbol.asyncIterator]()
  t.after(async () => {
    wsAc.abort()
    evAc.abort()
    await wsIter.return?.()
    await evIter.return?.()
  })

  wsLocalGate.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
  await readSome(wsIter, 1)
  evLocalGate.push({ type: 'ready' })
  await readUntil(evIter, (f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VA('s-perm'))
  await settle()

  const legWs1 = relayA1.streams.find((leg) => leg.namespace === 'workspace')
  legWs1.gate.push({
    type: 'baseline',
    value: {
      items: [{ workspaceId: 'w-perm', title: 'Repo', sessionIds: ['s-perm'] }],
      orderIds: ['w-perm'],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  })
  await readSome(wsIter, 4)

  // Step 1: transient offline keeps session & workspace.
  pool.remove(`entry-${SID_A}`)
  handle.notePoolEvent({ transientOfflineServerId: SID_A })
  await readSome(wsIter, 4)

  // Step 2: later permanent removal while still offline emits api-session/removed & removes workspace.
  handle.notePoolEvent({ removedServerId: SID_A })
  const [evRemoved] = await readSome(evIter, 1)
  assert.deepEqual(evRemoved, { type: 'emit', event: 'api-session/removed', args: [VA('s-perm')] })
  const wsRemove = await readSome(wsIter, 4)
  assert.deepEqual(wsRemove[0], { type: 'remove', workspaceId: VA('w-perm') })

  // Step 3: re-joining later uses incremented workspaceEpochs (#1~w-perm).
  const relayA2 = createMultiRelay(SID_A)
  relayA2.invokeValues['session/list'] = { items: [{ sessionId: 's-perm', updatedAt: 10, running: false }], hasMore: false }
  pool.add(makeEntry(SID_A, 'NodeA', relayA2))
  handle.notePoolEvent()
  await settle()
  const legWs2 = relayA2.streams.find((leg) => leg.namespace === 'workspace')
  legWs2.gate.push({
    type: 'baseline',
    value: {
      items: [{ workspaceId: 'w-perm', title: 'Repo', sessionIds: ['s-perm'] }],
      orderIds: ['w-perm'],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  })
  const wsRejoin = await readSome(wsIter, 4)
  assert.equal(wsRejoin[0].workspace.workspaceId, VA('#1~w-perm'))
})

test('0.3.0-alpha.1 rewind/rewind in pool mode: nudges summarySync and emits api-session/added for workspace-less child', async (t) => {
  const relayA = createMultiRelay(SID_A)
  relayA.invokeValues['session/list'] = {
    items: [{ sessionId: 'src-no-ws', updatedAt: 10, running: false }],
    hasMore: false,
  }
  relayA.invokeValues['rewind/rewind'] = { newSessionId: 'child-no-ws', sourceArchived: true }
  const pool = createFakePool([makeEntry(SID_A, 'NodeA', relayA)])
  const evLocalGate = createGate(undefined)
  const gateway = new FakeTypertGateway({
    rpc: { 'session/list': { ok: true, value: { items: [], hasMore: false } } },
  })
  gateway.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
    gateway.streamCalls.push({ endpoint, payload, uplink, peer, signal: legSignal, control })
    return evLocalGate.iterable
  }
  const { handle } = installPool(gateway, pool)
  t.after(() => handle.uninstall())

  const evAc = new AbortController()
  const evIter = (await gateway.wireTap('$events', { args: {} }, undefined, undefined, evAc.signal, { signal: evAc.signal }))[Symbol.asyncIterator]()
  t.after(async () => {
    evAc.abort()
    await evIter.return?.()
  })

  evLocalGate.push({ type: 'ready' })
  await readUntil(evIter, (f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VA('src-no-ws'))
  await settle()

  relayA.invokeValues['session/list'] = {
    items: [
      { sessionId: 'src-no-ws', updatedAt: 10, running: false },
      { sessionId: 'child-no-ws', origin: 'rewind', updatedAt: 100, running: false },
    ],
    hasMore: false,
  }
  const listCallsBefore = relayA.invokes.filter((i) => i.namespace === 'session' && i.method === 'list').length
  const rewindRes = await gateway.rpcBridge(
    'rewind/rewind',
    { args: { request: { sessionId: VA('src-no-ws'), retractedUserMessageId: 'msg-1' } } },
    undefined,
    gateway.operatorPeer(),
  )
  assert.equal(rewindRes.ok, true)
  assert.deepEqual(rewindRes.value, { newSessionId: VA('child-no-ws'), sourceArchived: true })

  const added = await readUntil(evIter, (f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VA('child-no-ws'))
  const addedFrame = added.find((f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VA('child-no-ws'))
  assert.deepEqual(addedFrame, {
    type: 'emit',
    event: 'api-session/added',
    args: [{ sessionId: VA('child-no-ws'), origin: 'rewind', updatedAt: 100, running: false }],
  })
  assert.equal(relayA.invokes.filter((i) => i.namespace === 'session' && i.method === 'list').length, listCallsBefore + 1)
})

test('0.3.0-alpha.1 rewind/rewind in pool mode: summarySync retries rejected session/list with bounded backoff', async (t) => {
  const clock = fakeClock()
  const relayA = createMultiRelay(SID_A)
  relayA.invokeValues['session/list'] = {
    items: [{ sessionId: 'src-no-ws', updatedAt: 10, running: false }],
    hasMore: false,
  }
  relayA.invokeValues['rewind/rewind'] = { newSessionId: 'child-timeout-ok', sourceArchived: true }
  const baseInvoke = relayA.invoke.bind(relayA)
  let failRewindList = false
  relayA.invoke = function (namespace, method, args, signal) {
    if (namespace === 'session' && method === 'list' && failRewindList) {
      failRewindList = false
      relayA.invokes.push({ namespace, method, args, signal })
      return Promise.reject(new RelayError('timeout', 'timed out'))
    }
    return baseInvoke(namespace, method, args, signal)
  }
  const pool = createFakePool([makeEntry(SID_A, 'NodeA', relayA)])
  const evLocalGate = createGate(undefined)
  const gateway = new FakeTypertGateway({
    rpc: { 'session/list': { ok: true, value: { items: [], hasMore: false } } },
  })
  gateway.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
    gateway.streamCalls.push({ endpoint, payload, uplink, peer, signal: legSignal, control })
    return evLocalGate.iterable
  }
  const { handle } = installPool(gateway, pool, { clock })
  t.after(() => handle.uninstall())

  const evAc = new AbortController()
  const evIter = (await gateway.wireTap('$events', { args: {} }, undefined, undefined, evAc.signal, { signal: evAc.signal }))[Symbol.asyncIterator]()
  t.after(async () => {
    evAc.abort()
    await evIter.return?.()
  })

  evLocalGate.push({ type: 'ready' })
  await readUntil(evIter, (f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VA('src-no-ws'))
  await settle()

  failRewindList = true
  relayA.invokeValues['session/list'] = {
    items: [
      { sessionId: 'src-no-ws', updatedAt: 10, running: false },
      { sessionId: 'child-timeout-ok', origin: 'rewind', updatedAt: 100, running: false },
    ],
    hasMore: false,
  }
  const listCallsBefore = relayA.invokes.filter((i) => i.namespace === 'session' && i.method === 'list').length
  const rewindRes = await gateway.rpcBridge(
    'rewind/rewind',
    { args: { request: { sessionId: VA('src-no-ws'), retractedUserMessageId: 'msg-1' } } },
    undefined,
    gateway.operatorPeer(),
  )
  assert.equal(rewindRes.ok, true)
  await settle()
  assert.equal(relayA.invokes.filter((i) => i.namespace === 'session' && i.method === 'list').length, listCallsBefore + 1)
  assert.ok(clock.pending >= 1)

  clock.advance(2_000)
  const added = await readUntil(evIter, (f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VA('child-timeout-ok'))
  const addedFrame = added.find((f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VA('child-timeout-ok'))
  assert.deepEqual(addedFrame, {
    type: 'emit',
    event: 'api-session/added',
    args: [{ sessionId: VA('child-timeout-ok'), origin: 'rewind', updatedAt: 100, running: false }],
  })
  assert.equal(relayA.invokes.filter((i) => i.namespace === 'session' && i.method === 'list').length, listCallsBefore + 2)
})

test('0.3.0-alpha.1 rewind/rewind in pool mode: duplicate queued ids consume only one attempt per round', async (t) => {
  const clock = fakeClock()
  const relayA = createMultiRelay(SID_A)
  relayA.invokeValues['session/list'] = {
    items: [{ sessionId: 'src-dup', updatedAt: 10, running: false }],
    hasMore: false,
  }
  relayA.invokeValues['rewind/rewind'] = { newSessionId: 'child-dup', sourceArchived: true }
  const baseInvoke = relayA.invoke.bind(relayA)
  let interceptActive = false
  let roundAfterReady = 0
  let resolveRound0
  relayA.invoke = function (namespace, method, args, signal) {
    if (namespace === 'session' && method === 'list' && interceptActive) {
      relayA.invokes.push({ namespace, method, args, signal })
      roundAfterReady += 1
      if (roundAfterReady === 1) {
        return new Promise((resolve) => {
          resolveRound0 = resolve
        })
      }
      if (roundAfterReady === 2) {
        return Promise.reject(new RelayError('timeout', 'timed out'))
      }
    }
    return baseInvoke(namespace, method, args, signal)
  }
  const pool = createFakePool([makeEntry(SID_A, 'NodeA', relayA)])
  const evLocalGate = createGate(undefined)
  const gateway = new FakeTypertGateway({
    rpc: { 'session/list': { ok: true, value: { items: [], hasMore: false } } },
  })
  gateway.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
    gateway.streamCalls.push({ endpoint, payload, uplink, peer, signal: legSignal, control })
    return evLocalGate.iterable
  }
  const { handle } = installPool(gateway, pool, { clock })
  t.after(() => handle.uninstall())

  const evAc = new AbortController()
  const evIter = (await gateway.wireTap('$events', { args: {} }, undefined, undefined, evAc.signal, { signal: evAc.signal }))[Symbol.asyncIterator]()
  t.after(async () => {
    evAc.abort()
    await evIter.return?.()
  })

  evLocalGate.push({ type: 'ready' })
  await readUntil(evIter, (f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VA('src-dup'))
  await settle()

  interceptActive = true
  handle.nudgeSummarySync([VA('other-id')])
  await settle()
  assert.equal(roundAfterReady, 1)

  await gateway.rpcBridge(
    'rewind/rewind',
    { args: { request: { sessionId: VA('src-dup'), retractedUserMessageId: 'msg-1' } } },
    undefined,
    gateway.operatorPeer(),
  )
  relayA.streams[0].gate.push({ type: 'emit', event: 'api-session/status', args: ['child-dup', true] })
  relayA.streams[0].gate.push({ type: 'emit', event: 'api-session/status', args: ['child-dup', false] })
  await readUntil(evIter, (f) => f.event === 'api-session/status' && f.args?.[0] === VA('child-dup') && f.args?.[1] === false)
  await settle()
  assert.equal(roundAfterReady, 1)

  relayA.invokeValues['session/list'] = {
    items: [
      { sessionId: 'src-dup', updatedAt: 10, running: false },
      { sessionId: 'other-id', updatedAt: 20, running: false },
      { sessionId: 'child-dup', origin: 'rewind', updatedAt: 100, running: false },
    ],
    hasMore: false,
  }
  resolveRound0({
    items: [
      { sessionId: 'src-dup', updatedAt: 10, running: false },
      { sessionId: 'other-id', updatedAt: 20, running: false },
    ],
    hasMore: false,
  })
  await settle()
  assert.equal(roundAfterReady, 2)
  assert.ok(clock.pending >= 1)

  clock.advance(2_000)
  const added = await readUntil(evIter, (f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VA('child-dup'))
  assert.equal(roundAfterReady, 3)
  assert.ok(added.some((f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VA('child-dup')))
})

test('0.3.0-alpha.1 rewind/rewind in pool mode: removing or offlining server A before 2s retry does not strand server B 3s retry', async (t) => {
  for (const mode of ['remove', 'offline']) {
    const clock = fakeClock()
    const relayA = createMultiRelay(SID_A)
    const relayB = createMultiRelay(SID_B)
    const childB = mode === 'remove' ? 'child-b' : 'child-b-offline'
    relayA.invokeValues['session/list'] = { items: [{ sessionId: 'src-a', updatedAt: 10, running: false }], hasMore: false }
    relayB.invokeValues['session/list'] = { items: [{ sessionId: 'src-b', updatedAt: 10, running: false }], hasMore: false }
    relayA.invokeValues['rewind/rewind'] = { newSessionId: 'child-a', sourceArchived: true }
    relayB.invokeValues['rewind/rewind'] = { newSessionId: childB, sourceArchived: true }

    let failNextA = false
    let failNextB = false
    const baseA = relayA.invoke.bind(relayA)
    relayA.invoke = (ns, m, a, s) => {
      if (ns === 'session' && m === 'list' && failNextA) {
        failNextA = false
        relayA.invokes.push({ namespace: ns, method: m, args: a, signal: s })
        return Promise.reject(new RelayError('timeout', 'timed out'))
      }
      return baseA(ns, m, a, s)
    }
    const baseB = relayB.invoke.bind(relayB)
    relayB.invoke = (ns, m, a, s) => {
      if (ns === 'session' && m === 'list' && failNextB) {
        failNextB = false
        relayB.invokes.push({ namespace: ns, method: m, args: a, signal: s })
        return Promise.reject(new RelayError('timeout', 'timed out'))
      }
      return baseB(ns, m, a, s)
    }

    const pool = createFakePool([makeEntry(SID_A, 'NodeA', relayA), makeEntry(SID_B, 'NodeB', relayB)])
    const evLocalGate = createGate(undefined)
    const gateway = new FakeTypertGateway({
      rpc: { 'session/list': { ok: true, value: { items: [], hasMore: false } } },
    })
    gateway.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
      gateway.streamCalls.push({ endpoint, payload, uplink, peer, signal: legSignal, control })
      return evLocalGate.iterable
    }
    const { handle } = installPool(gateway, pool, { clock })
    t.after(() => handle.uninstall())

    const evAc = new AbortController()
    const evIter = (await gateway.wireTap('$events', { args: {} }, undefined, undefined, evAc.signal, { signal: evAc.signal }))[Symbol.asyncIterator]()
    t.after(async () => {
      evAc.abort()
      await evIter.return?.()
    })

    evLocalGate.push({ type: 'ready' })
    await readUntil(evIter, (f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VB('src-b'))
    await settle()

    const listBBase = relayB.invokes.filter((i) => i.namespace === 'session' && i.method === 'list').length
    const bCallsSinceRewind = () => relayB.invokes.filter((i) => i.namespace === 'session' && i.method === 'list').length - listBBase

    // t = 0: A rewind times out -> retry armed at t = 2_000
    failNextA = true
    await gateway.rpcBridge('rewind/rewind', { args: { request: { sessionId: VA('src-a'), retractedUserMessageId: 'm1' } } }, undefined, gateway.operatorPeer())
    await settle()

    // t = 1_000: B rewind times out -> retry scheduled at t = 3_000
    clock.advance(1_000)
    failNextB = true
    relayB.invokeValues['session/list'] = {
      items: [
        { sessionId: 'src-b', updatedAt: 10, running: false },
        { sessionId: childB, origin: 'rewind', updatedAt: 100, running: false },
      ],
      hasMore: false,
    }
    await gateway.rpcBridge('rewind/rewind', { args: { request: { sessionId: VB('src-b'), retractedUserMessageId: 'm2' } } }, undefined, gateway.operatorPeer())
    await settle()
    assert.equal(bCallsSinceRewind(), 1)

    // t = 1_500: server A leaves or goes offline before its 2_000 deadline
    clock.advance(500)
    if (mode === 'remove') {
      pool.remove(`entry-${SID_A}`)
      handle.notePoolEvent({ removedServerId: SID_A })
    } else {
      relayA.transition('offline')
    }
    await settle()

    // t = 2_000 -> A deadline passes cleanly; t = 3_000 -> B retry still fires and announces childB
    clock.advance(500)
    await settle()
    assert.equal(bCallsSinceRewind(), 1, `${mode}: B should not fire early at 2_000`)

    clock.advance(1_000)
    const added = await readUntil(evIter, (f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VB(childB))
    assert.equal(bCallsSinceRewind(), 2, `${mode}: B retry must not be stranded after A stops`)
    assert.ok(added.some((f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VB(childB)))
  }
})

test('0.3.0-alpha.1 rewind/rewind in pool mode: reconnect refresh on server A while server B session/list is in flight announces child without stranding', async (t) => {
  for (const emptyRetryAtFirst of [false, true]) {
    const clock = fakeClock()
    const relayA = createMultiRelay(SID_A)
    const relayB = createMultiRelay(SID_B)
    const childA = emptyRetryAtFirst ? 'child-a-reconn-empty' : 'child-a-reconn'
    const otherB = emptyRetryAtFirst ? 'other-b-2' : 'other-b'
    relayA.invokeValues['session/list'] = { items: [{ sessionId: 'src-a', updatedAt: 10, running: false }], hasMore: false }
    relayB.invokeValues['session/list'] = { items: [{ sessionId: 'src-b', updatedAt: 10, running: false }], hasMore: false }
    relayA.invokeValues['rewind/rewind'] = { newSessionId: childA, sourceArchived: true }

    let failNextA = false
    let parkNextB = false
    let resolveBList
    const baseA = relayA.invoke.bind(relayA)
    relayA.invoke = (ns, m, a, s) => {
      if (ns === 'session' && m === 'list' && failNextA) {
        failNextA = false
        relayA.invokes.push({ namespace: ns, method: m, args: a, signal: s })
        return Promise.reject(new RelayError('timeout', 'timed out'))
      }
      return baseA(ns, m, a, s)
    }
    const baseB = relayB.invoke.bind(relayB)
    relayB.invoke = (ns, m, a, s) => {
      if (ns === 'session' && m === 'list' && parkNextB) {
        parkNextB = false
        relayB.invokes.push({ namespace: ns, method: m, args: a, signal: s })
        return new Promise((resolve) => {
          resolveBList = resolve
        })
      }
      return baseB(ns, m, a, s)
    }

    const pool = createFakePool([makeEntry(SID_A, 'NodeA', relayA), makeEntry(SID_B, 'NodeB', relayB)])
    const evLocalGate = createGate(undefined)
    const gateway = new FakeTypertGateway({
      rpc: { 'session/list': { ok: true, value: { items: [], hasMore: false } } },
    })
    gateway.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
      gateway.streamCalls.push({ endpoint, payload, uplink, peer, signal: legSignal, control })
      return evLocalGate.iterable
    }
    const { handle } = installPool(gateway, pool, { clock })
    t.after(() => handle.uninstall())

    const evAc = new AbortController()
    const evIter = (await gateway.wireTap('$events', { args: {} }, undefined, undefined, evAc.signal, { signal: evAc.signal }))[Symbol.asyncIterator]()
    t.after(async () => {
      evAc.abort()
      await evIter.return?.()
    })

    evLocalGate.push({ type: 'ready' })
    await readUntil(evIter, (f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VB('src-b'))
    await settle()

    // A's workspace-less rewind list fails once (retry scheduled at +2s)
    failNextA = true
    await gateway.rpcBridge('rewind/rewind', { args: { request: { sessionId: VA('src-a'), retractedUserMessageId: 'm1' } } }, undefined, gateway.operatorPeer())
    await settle()

    if (emptyRetryAtFirst) {
      // Offline before 2s, let timer fire empty so retryAt clears before reconnect
      clock.advance(500)
      relayA.transition('offline')
      await settle()
      clock.advance(1_500)
      await settle()
    } else {
      relayA.transition('offline')
      await settle()
    }

    // Start a parked summary list on B so summarySyncInFlight === true when A reconnects
    parkNextB = true
    handle.nudgeSummarySync([VB(otherB)])
    await settle()
    assert.equal(typeof resolveBList, 'function')

    relayA.invokeValues['session/list'] = {
      items: [
        { sessionId: 'src-a', updatedAt: 10, running: false },
        { sessionId: childA, origin: 'rewind', updatedAt: 100, running: false },
      ],
      hasMore: false,
    }
    relayA.transition('online')
    await settle()

    // Status sync runs, but reconnect refresh waits in pendingRefreshServers until B settles
    const statusFrames = await readUntil(evIter, (f) => f.event === 'api-session/status' && f.args?.[0] === VA(childA))
    assert.equal(
      statusFrames.some((f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VA(childA)),
      false,
    )

    // Resolving B immediately drains A's queued reconnect refresh without further nudges or timers
    resolveBList({
      items: [
        { sessionId: 'src-b', updatedAt: 10, running: false },
        { sessionId: otherB, updatedAt: 20, running: false },
      ],
      hasMore: false,
    })
    const afterB = await readUntil(evIter, (f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VA(childA))
    assert.ok(afterB.some((f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VA(childA)))
  }
})

test('0.3.0-alpha.1 rewind/rewind in pool mode: reconnect summary timeout after offline timer expiry still retries child announce', async (t) => {
  const clock = fakeClock()
  const relayA = createMultiRelay(SID_A)
  const relayB = createMultiRelay(SID_B)
  relayA.invokeValues['session/list'] = { items: [{ sessionId: 'src-a', updatedAt: 10, running: false }], hasMore: false }
  relayB.invokeValues['session/list'] = { items: [{ sessionId: 'src-b', updatedAt: 10, running: false }], hasMore: false }
  relayA.invokeValues['rewind/rewind'] = { newSessionId: 'child-a-reconn-timeout', sourceArchived: true }

  let failNextA = false
  let parkNextB = false
  let resolveBList
  const baseA = relayA.invoke.bind(relayA)
  relayA.invoke = (ns, m, a, s) => {
    if (ns === 'session' && m === 'list' && failNextA) {
      failNextA = false
      relayA.invokes.push({ namespace: ns, method: m, args: a, signal: s })
      return Promise.reject(new RelayError('timeout', 'timed out'))
    }
    return baseA(ns, m, a, s)
  }
  const baseB = relayB.invoke.bind(relayB)
  relayB.invoke = (ns, m, a, s) => {
    if (ns === 'session' && m === 'list' && parkNextB) {
      parkNextB = false
      relayB.invokes.push({ namespace: ns, method: m, args: a, signal: s })
      return new Promise((resolve) => {
        resolveBList = resolve
      })
    }
    return baseB(ns, m, a, s)
  }

  const pool = createFakePool([makeEntry(SID_A, 'NodeA', relayA), makeEntry(SID_B, 'NodeB', relayB)])
  const evLocalGate = createGate(undefined)
  const gateway = new FakeTypertGateway({
    rpc: { 'session/list': { ok: true, value: { items: [], hasMore: false } } },
  })
  gateway.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
    gateway.streamCalls.push({ endpoint, payload, uplink, peer, signal: legSignal, control })
    return evLocalGate.iterable
  }
  const { handle } = installPool(gateway, pool, { clock })
  t.after(() => handle.uninstall())

  const evAc = new AbortController()
  const evIter = (await gateway.wireTap('$events', { args: {} }, undefined, undefined, evAc.signal, { signal: evAc.signal }))[Symbol.asyncIterator]()
  t.after(async () => {
    evAc.abort()
    await evIter.return?.()
  })

  evLocalGate.push({ type: 'ready' })
  await readUntil(evIter, (f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VB('src-b'))
  await settle()

  // Initial list fails at t=0, offline at t=500, offline timer fires empty at t=2000 clearing retryAt
  failNextA = true
  await gateway.rpcBridge('rewind/rewind', { args: { request: { sessionId: VA('src-a'), retractedUserMessageId: 'm1' } } }, undefined, gateway.operatorPeer())
  await settle()
  clock.advance(500)
  relayA.transition('offline')
  await settle()
  clock.advance(1_500)
  await settle()

  // B starts a parked list while A reconnects
  parkNextB = true
  handle.nudgeSummarySync([VB('other-b-timeout')])
  await settle()

  relayA.invokeValues['session/list'] = {
    items: [
      { sessionId: 'src-a', updatedAt: 10, running: false },
      { sessionId: 'child-a-reconn-timeout', origin: 'rewind', updatedAt: 100, running: false },
    ],
    hasMore: false,
  }
  relayA.transition('online')
  await settle()
  await readUntil(evIter, (f) => f.event === 'api-session/status' && f.args?.[0] === VA('child-a-reconn-timeout'))

  // Fail A's drained reconnect summary list once while A is online
  const aCallsBeforeDrain = relayA.invokes.filter((i) => i.namespace === 'session' && i.method === 'list').length
  failNextA = true
  resolveBList({
    items: [
      { sessionId: 'src-b', updatedAt: 10, running: false },
      { sessionId: 'other-b-timeout', updatedAt: 20, running: false },
    ],
    hasMore: false,
  })
  await settle()
  assert.equal(relayA.invokes.filter((i) => i.namespace === 'session' && i.method === 'list').length, aCallsBeforeDrain + 1)
  assert.ok(clock.pending >= 1)

  // Advancing 2s triggers retry on A and emits api-session/added
  clock.advance(2_000)
  const added = await readUntil(evIter, (f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VA('child-a-reconn-timeout'))
  assert.equal(relayA.invokes.filter((i) => i.namespace === 'session' && i.method === 'list').length, aCallsBeforeDrain + 2)
  assert.ok(added.some((f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VA('child-a-reconn-timeout')))
})

test('0.3.0-alpha.1 rewind/rewind in pool mode: transient peer unmount before queued drain still retries reconnect summary timeout', async (t) => {
  const clock = fakeClock()
  const relayA = createMultiRelay(SID_A)
  const relayB = createMultiRelay(SID_B)
  relayA.invokeValues['session/list'] = { items: [{ sessionId: 'src-a', updatedAt: 10, running: false }], hasMore: false }
  relayB.invokeValues['session/list'] = { items: [{ sessionId: 'src-b', updatedAt: 10, running: false }], hasMore: false }
  relayA.invokeValues['rewind/rewind'] = { newSessionId: 'child-a-transient-unmount', sourceArchived: true }

  let parkNextB = false
  let resolveBList
  const baseB = relayB.invoke.bind(relayB)
  relayB.invoke = (ns, m, a, s) => {
    if (ns === 'session' && m === 'list' && parkNextB) {
      parkNextB = false
      relayB.invokes.push({ namespace: ns, method: m, args: a, signal: s })
      return new Promise((resolve) => {
        resolveBList = resolve
      })
    }
    return baseB(ns, m, a, s)
  }

  const pool = createFakePool([makeEntry(SID_A, 'NodeA', relayA), makeEntry(SID_B, 'NodeB', relayB)])
  const evLocalGate = createGate(undefined)
  const gateway = new FakeTypertGateway({
    rpc: { 'session/list': { ok: true, value: { items: [], hasMore: false } } },
  })
  gateway.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
    gateway.streamCalls.push({ endpoint, payload, uplink, peer, signal: legSignal, control })
    return evLocalGate.iterable
  }
  const { handle } = installPool(gateway, pool, { clock })
  t.after(() => handle.uninstall())

  const evAc = new AbortController()
  const evIter = (await gateway.wireTap('$events', { args: {} }, undefined, undefined, evAc.signal, { signal: evAc.signal }))[Symbol.asyncIterator]()
  t.after(async () => {
    evAc.abort()
    await evIter.return?.()
  })

  evLocalGate.push({ type: 'ready' })
  await readUntil(evIter, (f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VB('src-b'))
  await settle()

  // Park B's session/list so A's workspace-less rewind queues in midFlightBatches with zero askAttempts
  parkNextB = true
  handle.nudgeSummarySync([VB('other-b-unmount')])
  await settle()
  assert.equal(typeof resolveBList, 'function')

  const rewindRes = await gateway.rpcBridge(
    'rewind/rewind',
    { args: { request: { sessionId: VA('src-a'), retractedUserMessageId: 'm1' } } },
    undefined,
    gateway.operatorPeer(),
  )
  assert.equal(rewindRes.ok, true)
  await settle()

  // Transiently unmount A while its child ID is still queued behind B
  pool.remove(`entry-${SID_A}`)
  handle.notePoolEvent({ transientOfflineServerId: SID_A })
  await settle()

  resolveBList({
    items: [
      { sessionId: 'src-b', updatedAt: 10, running: false },
      { sessionId: 'other-b-unmount', updatedAt: 20, running: false },
    ],
    hasMore: false,
  })
  await readUntil(evIter, (f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VB('other-b-unmount'))
  await settle()

  // Remount A with a fresh relay whose status sync succeeds (1st) and summary sync times out (2nd)
  const relayA2 = createMultiRelay(SID_A)
  relayA2.invokeValues['session/list'] = {
    items: [
      { sessionId: 'src-a', updatedAt: 10, running: false },
      { sessionId: 'child-a-transient-unmount', origin: 'rewind', updatedAt: 100, running: false },
    ],
    hasMore: false,
  }
  const baseA2 = relayA2.invoke.bind(relayA2)
  let a2ListCalls = 0
  relayA2.invoke = (ns, m, a, s) => {
    if (ns === 'session' && m === 'list') {
      a2ListCalls += 1
      if (a2ListCalls === 2) {
        relayA2.invokes.push({ namespace: ns, method: m, args: a, signal: s })
        return Promise.reject(new RelayError('timeout', 'timed out'))
      }
    }
    return baseA2(ns, m, a, s)
  }

  pool.add(makeEntry(SID_A, 'NodeA', relayA2))
  handle.notePoolEvent()
  await settle()
  await readUntil(evIter, (f) => f.event === 'api-session/status' && f.args?.[0] === VA('child-a-transient-unmount'))

  assert.equal(relayA2.invokes.filter((i) => i.namespace === 'session' && i.method === 'list').length, 2)
  assert.ok(clock.pending >= 1)

  clock.advance(2_000)
  const added = await readUntil(evIter, (f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VA('child-a-transient-unmount'))
  assert.equal(relayA2.invokes.filter((i) => i.namespace === 'session' && i.method === 'list').length, 3)
  assert.ok(added.some((f) => f.event === 'api-session/added' && f.args?.[0]?.sessionId === VA('child-a-transient-unmount')))
})

test('summarySync in pool mode: multiple nudges before $events ready preserve all servers batches across initial timeout', async (t) => {
  const clock = fakeClock()
  const relayA = createMultiRelay(SID_A)
  const relayB = createMultiRelay(SID_B)
  relayA.invokeValues['session/list'] = {
    items: [
      { sessionId: 'pre-a-open', updatedAt: 10, running: false },
      { sessionId: 'pre-a-ready', updatedAt: 20, running: false },
    ],
    hasMore: false,
  }
  relayB.invokeValues['session/list'] = {
    items: [
      { sessionId: 'pre-b-open', updatedAt: 10, running: false },
      { sessionId: 'pre-b-ready', updatedAt: 20, running: false },
    ],
    hasMore: false,
  }
  let failNextSummaryA = true
  let failNextSummaryB = true
  const baseA = relayA.invoke.bind(relayA)
  relayA.invoke = (ns, m, a, s) => {
    if (ns === 'session' && m === 'list' && failNextSummaryA) {
      failNextSummaryA = false
      relayA.invokes.push({ namespace: ns, method: m, args: a, signal: s })
      return Promise.reject(new RelayError('timeout', 'timed out'))
    }
    return baseA(ns, m, a, s)
  }
  const baseB = relayB.invoke.bind(relayB)
  relayB.invoke = (ns, m, a, s) => {
    if (ns === 'session' && m === 'list' && failNextSummaryB) {
      failNextSummaryB = false
      relayB.invokes.push({ namespace: ns, method: m, args: a, signal: s })
      return Promise.reject(new RelayError('timeout', 'timed out'))
    }
    return baseB(ns, m, a, s)
  }

  const pool = bothPool(relayA, relayB)
  const evLocalGate = createGate(undefined)
  const gateway = new FakeTypertGateway({
    rpc: { 'session/list': { ok: true, value: { items: [], hasMore: false } } },
  })
  gateway.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
    gateway.streamCalls.push({ endpoint, payload, uplink, peer, signal: legSignal, control })
    return evLocalGate.iterable
  }
  const { handle } = installPool(gateway, pool, { clock })
  t.after(() => handle.uninstall())

  // Nudge consecutive batches before $events opens
  handle.nudgeSummarySync([VA('pre-a-open')])
  handle.nudgeSummarySync([VB('pre-b-open')])

  const evAc = new AbortController()
  const evIter = (await gateway.wireTap('$events', { args: {} }, undefined, undefined, evAc.signal, { signal: evAc.signal }))[Symbol.asyncIterator]()
  t.after(async () => {
    evAc.abort()
    await evIter.return?.()
  })
  const firstFramePromise = evIter.next()
  await settle()

  // Nudge consecutive batches after $events opens (stream listener attached) but before local ready
  handle.nudgeSummarySync([VA('pre-a-ready')])
  handle.nudgeSummarySync([VB('pre-b-ready')])

  evLocalGate.push({ type: 'ready' })
  const firstFrame = await firstFramePromise
  assert.deepEqual(firstFrame.value, { type: 'ready' })
  await readUntil(evIter, (f) => f.event === 'api-session/status' && f.args?.[0] === VB('pre-b-ready'))
  await settle()

  assert.ok(clock.pending >= 1)
  clock.advance(2_000)

  const expected = new Set([VA('pre-a-open'), VA('pre-a-ready'), VB('pre-b-open'), VB('pre-b-ready')])
  const seen = new Set()
  const deadlineFrames = await readUntil(
    evIter,
    (f) => {
      if (f.event === 'api-session/added' && typeof f.args?.[0]?.sessionId === 'string') {
        seen.add(f.args[0].sessionId)
      }
      return [...expected].every((id) => seen.has(id))
    },
    20,
  )
  assert.ok(deadlineFrames.length > 0)
  for (const id of expected) {
    assert.ok(seen.has(id), `expected api-session/added for ${id}`)
  }
})

test('hot-reloading installIntercept on the same gateway preserves workspace epochs across reloads', async (t) => {
  const gateway = new FakeTypertGateway({ rpc: { 'session/list': { ok: true, value: { items: [], hasMore: false } } } })
  const wsLocalGate1 = createGate(undefined)
  const wsLocalGate2 = createGate(undefined)
  let currentLocalGate = wsLocalGate1
  gateway.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
    gateway.streamCalls.push({ endpoint, payload, uplink, peer, signal: legSignal, control })
    return currentLocalGate.iterable
  }
  const relayA1 = createMultiRelay(SID_A)
  const pool1 = createFakePool([makeEntry(SID_A, 'A', relayA1)])
  const { handle: h1 } = installPool(gateway, pool1)

  const ac1 = new AbortController()
  const wsIter1 = (await gateway.wireTap('workspace/follow', { args: {} }, undefined, undefined, ac1.signal, { signal: ac1.signal }))[Symbol.asyncIterator]()
  wsLocalGate1.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
  await readSome(wsIter1, 1)

  relayA1.streams.find((leg) => leg.namespace === 'workspace').gate.push(workspaceBaseline('w-hot', 'HotWS', ['s-hot']))
  const firstMount = await readSome(wsIter1, 4)
  assert.equal(firstMount[0].workspace.workspaceId, VA('w-hot'))

  pool1.remove(`entry-${SID_A}`)
  h1.notePoolEvent({ removedServerId: SID_A })
  const removed = await readSome(wsIter1, 4)
  assert.deepEqual(removed[0], { type: 'remove', workspaceId: VA('w-hot') })
  ac1.abort()
  await wsIter1.return?.()
  h1.uninstall()

  currentLocalGate = wsLocalGate2
  const relayA2 = createMultiRelay(SID_A)
  relayA2.invokeValues['workspace/insertSessionBefore'] = {
    workspace: { workspaceId: 'w-hot', path: '/hot', title: 'HotWS', sessionIds: ['s-hot'], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
  }
  const pool2 = createFakePool([makeEntry(SID_A, 'A', relayA2)])
  const { handle: h2 } = installPool(gateway, pool2)
  t.after(() => h2.uninstall())
  const ac2 = new AbortController()
  const wsIter2 = (await gateway.wireTap('workspace/follow', { args: {} }, undefined, undefined, ac2.signal, { signal: ac2.signal }))[Symbol.asyncIterator]()
  t.after(async () => {
    ac2.abort()
    await wsIter2.return?.()
  })

  wsLocalGate2.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
  const firstLocal2 = await readSome(wsIter2, 1)
  assert.equal(firstLocal2[0].type, 'baseline')
  const legWs2 = relayA2.streams.find((leg) => leg.namespace === 'workspace')
  assert.ok(legWs2)
  legWs2.gate.push(workspaceBaseline('w-hot', 'HotWS', ['s-hot']))
  const remounted = await readSome(wsIter2, 4)
  assert.equal(remounted[0].workspace.workspaceId, VA('#1~w-hot'), 'hot-reload must preserve bumped epoch on same gateway')

  const insertRes = await gateway.rpcBridge(
    'workspace/insertSessionBefore',
    { args: { request: { workspaceId: VA('#1~w-hot'), sessionId: VA('s-hot') } } },
    undefined,
    undefined,
  )
  assert.equal(insertRes.ok, true)
  assert.equal(insertRes.value.workspace.workspaceId, VA('#1~w-hot'))
})

test('mergedGlobalStreamMulti merges remote workspaces into local replace frames', async (t) => {
  const relayA = createMultiRelay(SID_A)
  const pool = createFakePool([makeEntry(SID_A, 'A', relayA)])
  const wsLocalGate = createGate(undefined)
  const gateway = new FakeTypertGateway({ rpc: { 'session/list': { ok: true, value: { items: [], hasMore: false } } } })
  gateway.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
    gateway.streamCalls.push({ endpoint, payload, uplink, peer, signal: legSignal, control })
    return wsLocalGate.iterable
  }
  const { handle } = installPool(gateway, pool)
  t.after(() => handle.uninstall())

  const ac = new AbortController()
  const wsIter = (await gateway.wireTap('workspace/follow', { args: {} }, undefined, undefined, ac.signal, { signal: ac.signal }))[Symbol.asyncIterator]()
  t.after(async () => {
    ac.abort()
    await wsIter.return?.()
  })

  wsLocalGate.push({ type: 'baseline', value: { items: [{ workspaceId: 'ws-local', path: '/l', title: 'L', sessionIds: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }], archivedSessionIds: [], pinnedSessionIds: [] } })
  await readSome(wsIter, 1)
  relayA.streams.find((leg) => leg.namespace === 'workspace').gate.push(workspaceBaseline('w-rep', 'RepWS', ['s-rep']))
  await readSome(wsIter, 4)

  wsLocalGate.push({ type: 'replace', value: { items: [{ workspaceId: 'ws-local', path: '/l', title: 'L', sessionIds: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }], archivedSessionIds: [], pinnedSessionIds: [] } })
  const [replaced] = await readSome(wsIter, 1)
  assert.equal(replaced.type, 'replace')
  assert.deepEqual(replaced.value.items.map((w) => w.workspaceId), [VA('w-rep'), 'ws-local'])
})

test('0.4.0-alpha.1 mergedGlobalStreamMulti: 0.3.x local consumer never receives environment increments across local-first, remote-first, and slot removal', async (t) => {
  const envView = (environmentId, pathStr) => ({
    environmentId,
    resources: [{ kind: 'dir', path: pathStr }],
    createdAt: '2026-12-23T00:00:00.000Z',
    updatedAt: '2026-12-23T00:00:00.000Z',
  })
  const remote04Baseline = (wsId, title, envId) => ({
    type: 'baseline',
    value: {
      items: [{ workspaceId: wsId, path: `/${wsId}`, title, defaultEnvironmentId: envId, sessionIds: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }],
      environments: [envView(envId, `/${wsId}`)],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  })
  const local03Baseline = {
    type: 'baseline',
    value: {
      items: [{ workspaceId: 'ws-local', path: '/l', title: 'L', sessionIds: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  }
  const assertNoEnvIncrements = (frames, label) => {
    const bad = frames.filter((f) => f && (f.type === 'environment' || f.type === 'environmentRemoved'))
    assert.deepEqual(bad, [], `${label}: 0.3.x consumer must not receive environment increments`)
  }

  // (1) Local-first with two 0.4.0 remotes + incremental env/remove + slot removal
  {
    const relayA = createMultiRelay(SID_A)
    const relayB = createMultiRelay(SID_B)
    const pool = createFakePool([makeEntry(SID_A, 'A', relayA), makeEntry(SID_B, 'B', relayB)])
    const wsLocalGate = createGate(undefined)
    const gateway = new FakeTypertGateway({ rpc: { 'session/list': { ok: true, value: { items: [], hasMore: false } } } })
    gateway.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
      gateway.streamCalls.push({ endpoint, payload, uplink, peer, signal: legSignal, control })
      return wsLocalGate.iterable
    }
    const { handle } = installPool(gateway, pool)
    const ac = new AbortController()
    const wsIter = (await gateway.wireTap('workspace/follow', { args: {} }, undefined, undefined, ac.signal, { signal: ac.signal }))[Symbol.asyncIterator]()
    t.after(async () => {
      ac.abort()
      await wsIter.return?.()
      handle.uninstall()
    })

    wsLocalGate.push(local03Baseline)
    const [first] = await readSome(wsIter, 1)
    assert.equal(first.type, 'baseline')
    assert.equal('environments' in first.value, false)

    const legA = relayA.streams.find((leg) => leg.namespace === 'workspace')
    const legB = relayB.streams.find((leg) => leg.namespace === 'workspace')
    legA.gate.push(remote04Baseline('w-a', 'A', 'env'))
    const outA = await readSome(wsIter, 4)
    assertNoEnvIncrements(outA, 'multi local-first A baseline')
    assert.deepEqual(outA.map((f) => f.type), ['upsert', 'order', 'archived', 'pinned'])

    legB.gate.push(remote04Baseline('w-b', 'B', 'env'))
    const outB = await readSome(wsIter, 4)
    assertNoEnvIncrements(outB, 'multi local-first B baseline')
    assert.deepEqual(outB.map((f) => f.type), ['upsert', 'order', 'archived', 'pinned'])

    // Incremental environment & environmentRemoved from A are suppressed
    legA.gate.push({ type: 'environment', environment: envView('env', '/w-a-v2') })
    legA.gate.push({ type: 'environmentRemoved', environmentId: 'env' })
    await new Promise((r) => setImmediate(r))
    wsLocalGate.push({ type: 'order', workspaceIds: ['ws-local'] })
    const [orderProbe] = await readSome(wsIter, 1)
    assert.equal(orderProbe.type, 'order')

    // Removing slot A emits remove + trio, never environmentRemoved
    pool.remove(`entry-${SID_A}`)
    handle.notePoolEvent()
    const afterRemove = await readSome(wsIter, 4)
    assertNoEnvIncrements(afterRemove, 'multi local-first removeSlot')
    assert.deepEqual(afterRemove.map((f) => f.type), ['remove', 'order', 'archived', 'pinned'])
  }

  // (2) Remote-first with 0.4.0 remote and 0.3.x local
  {
    const relayA = createMultiRelay(SID_A)
    const pool = createFakePool([makeEntry(SID_A, 'A', relayA)])
    const wsLocalGate = createGate(undefined)
    const gateway = new FakeTypertGateway({ rpc: { 'session/list': { ok: true, value: { items: [], hasMore: false } } } })
    gateway.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
      gateway.streamCalls.push({ endpoint, payload, uplink, peer, signal: legSignal, control })
      return wsLocalGate.iterable
    }
    const { handle } = installPool(gateway, pool)
    const ac = new AbortController()
    const wsIter = (await gateway.wireTap('workspace/follow', { args: {} }, undefined, undefined, ac.signal, { signal: ac.signal }))[Symbol.asyncIterator]()
    t.after(async () => {
      ac.abort()
      await wsIter.return?.()
      handle.uninstall()
    })

    // Start the async generator so the remote slot opens and delivers baseline before local baseline
    const firstPromise = wsIter.next()
    await new Promise((r) => setImmediate(r))
    const legA = relayA.streams.find((leg) => leg.namespace === 'workspace')
    assert.ok(legA)
    legA.gate.push(remote04Baseline('w-a', 'A', 'env'))
    await new Promise((r) => setImmediate(r))

    wsLocalGate.push(local03Baseline)
    const firstResult = await firstPromise
    assert.equal(firstResult.done, false)
    const [secondFrame] = await readSome(wsIter, 1)
    const afterLocal = [firstResult.value, secondFrame]
    assert.deepEqual(afterLocal.map((f) => f.type), ['baseline', 'upsert'])
    assert.equal('environments' in afterLocal[0].value, false)

    legA.gate.push({ type: 'environmentRemoved', environmentId: 'env' })
    await new Promise((r) => setImmediate(r))
    wsLocalGate.push({ type: 'order', workspaceIds: ['ws-local'] })
    const [orderProbe] = await readSome(wsIter, 1)
    assert.equal(orderProbe.type, 'order')
  }
})

test('0.4.0-alpha.1 mergedGlobalStreamMulti: recreated default environment upserts only the affected peer workspace', async (t) => {
  const envView = (environmentId, pathStr) => ({
    environmentId,
    resources: [{ kind: 'dir', path: pathStr }],
    createdAt: '2026-12-23T00:00:00.000Z',
    updatedAt: '2026-12-23T00:00:00.000Z',
  })
  const remote04Baseline = (wsId, title, envId) => ({
    type: 'baseline',
    value: {
      items: [{ workspaceId: wsId, path: `/${wsId}`, title, defaultEnvironmentId: envId, sessionIds: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }],
      environments: [envView(envId, `/${wsId}`)],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  })

  const relayA = createMultiRelay(SID_A)
  const relayB = createMultiRelay(SID_B)
  const pool = createFakePool([makeEntry(SID_A, 'A', relayA), makeEntry(SID_B, 'B', relayB)])
  const wsLocalGate = createGate(undefined)
  const gateway = new FakeTypertGateway({ rpc: { 'session/list': { ok: true, value: { items: [], hasMore: false } } } })
  gateway.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
    gateway.streamCalls.push({ endpoint, payload, uplink, peer, signal: legSignal, control })
    return wsLocalGate.iterable
  }
  const { handle } = installPool(gateway, pool)
  const ac = new AbortController()
  const wsIter = (await gateway.wireTap('workspace/follow', { args: {} }, undefined, undefined, ac.signal, { signal: ac.signal }))[Symbol.asyncIterator]()
  t.after(async () => {
    ac.abort()
    await wsIter.return?.()
    handle.uninstall()
  })

  wsLocalGate.push({
    type: 'baseline',
    value: {
      items: [{ workspaceId: 'ws-local', path: '/l', title: 'L', sessionIds: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }],
      environments: [],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  })
  await readSome(wsIter, 1)

  const legA = relayA.streams.find((leg) => leg.namespace === 'workspace')
  const legB = relayB.streams.find((leg) => leg.namespace === 'workspace')
  legA.gate.push(remote04Baseline('w-a', 'A', 'env'))
  const initA = await readSome(wsIter, 5)
  assert.equal(initA.find((f) => f.type === 'upsert').workspace.defaultEnvironmentId, VA('env'))

  legB.gate.push(remote04Baseline('w-b', 'B', 'env'))
  const initB = await readSome(wsIter, 5)
  assert.equal(initB.find((f) => f.type === 'upsert').workspace.defaultEnvironmentId, VB('env'))

  // Peer A removes and recreates 'env' -> only Peer A's workspace is upserted to #1~env
  legA.gate.push({ type: 'environmentRemoved', environmentId: 'env' })
  const [removedA] = await readSome(wsIter, 1)
  assert.deepEqual(removedA, { type: 'environmentRemoved', environmentId: VA('env') })

  legA.gate.push({ type: 'environment', environment: envView('env', '/w-a-recreated') })
  const recreatedA = await readSome(wsIter, 5)
  assert.equal(recreatedA[0].type, 'environment')
  assert.equal(recreatedA[0].environment.environmentId, VA('#1~env'))
  assert.equal(recreatedA[1].type, 'upsert')
  assert.equal(recreatedA[1].workspace.workspaceId, VA('w-a'))
  assert.equal(recreatedA[1].workspace.defaultEnvironmentId, VA('#1~env'))
  assert.deepEqual(recreatedA.slice(2).map((f) => f.type), ['order', 'archived', 'pinned'])

  // Peer B's same-name 'env' remains at epoch 0 (updating it emits only Peer B's environment frame)
  legB.gate.push({ type: 'environment', environment: envView('env', '/w-b-v2') })
  const updatedB = await readSome(wsIter, 1)
  assert.equal(updatedB[0].type, 'environment')
  assert.equal(updatedB[0].environment.environmentId, VB('env'))
})

test('0.4.0-alpha.2 session/searchStream pool fan-out: splits seen per server, streams incrementally, mixes native + legacy fallback + degraded failure', async (t) => {
  const SID_C = 'ccc33333'
  const relayA = createMultiRelay(SID_A)
  const relayB = createMultiRelay(SID_B)
  const relayC = createMultiRelay(SID_C)

  relayB.openStream = (namespace, method, args, signal) => {
    relayB.streams.push({ namespace, method, args, signal })
    return (async function* () {
      throw new RelayError('forbidden-method', 'old server', 403)
    })()
  }
  relayB.invokeValues['session/search'] = {
    items: [
      { sessionId: 'b-seen', title: 'Skip', snippet: 'skip' },
      { sessionId: 'b-hit', title: 'Legacy B', snippet: 'hit from B' },
    ],
    hasMore: false,
  }

  relayC.openStream = (namespace, method, args, signal) => {
    relayC.streams.push({ namespace, method, args, signal })
    return (async function* () {
      throw new RelayError('offline', 'server C down', 503)
    })()
  }

  const pool = createFakePool([
    makeEntry(SID_A, 'A', relayA),
    makeEntry(SID_B, 'B', relayB),
    makeEntry(SID_C, 'C', relayC),
  ])
  const localGate = createGate(undefined)
  const gateway = new FakeTypertGateway()
  gateway.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
    gateway.streamCalls.push({ endpoint, payload, uplink, peer, signal: legSignal, control })
    return localGate.iterable
  }
  const { handle } = installPool(gateway, pool)
  t.after(() => handle.uninstall())

  const stream = await gateway.wireStream.open(
    'session/searchStream',
    {
      args: {
        request: {
          query: 'token',
          seen: ['l-seen', VA('a-seen'), VB('b-seen'), toVirtual('dddd4444', 'unknown')],
        },
      },
    },
    undefined,
    undefined,
    undefined,
  )
  const iter = stream[Symbol.asyncIterator]()
  const firstPromise = iter.next()
  await waitFor(() => relayA.streams.length >= 1, { timeoutMs: 2000, intervalMs: 5, label: 'server A searchStream opened' })

  assert.deepEqual(gateway.streamCalls[0].payload.args, {
    request: { query: 'token', seen: ['l-seen'] },
  })
  assert.deepEqual(relayA.streams[0].args, {
    request: { query: 'token', seen: ['a-seen'] },
  })
  assert.deepEqual(relayB.streams[0].args, {
    request: { query: 'token', seen: ['b-seen'] },
  })

  relayA.streams[0].gate.push({
    type: 'matches',
    items: [{ sessionId: 'a-hit', field: 'prompt', snippet: 'hit from A', highlights: [{ start: 0, end: 3 }] }],
  })
  relayA.streams[0].gate.push({
    type: 'done',
    hasMore: true,
    available: true,
    complete: false,
    progress: { state: 'indexing' },
  })
  relayA.streams[0].gate.finish()

  localGate.push({
    type: 'matches',
    items: [{ sessionId: 'l-hit', field: 'title', snippet: 'hit from local', highlights: [] }],
  })
  localGate.push({ type: 'done', hasMore: false, available: true, complete: true })
  localGate.finish()

  const frames = []
  const firstStep = await firstPromise
  if (!firstStep.done) frames.push(firstStep.value)
  for await (const f of { [Symbol.asyncIterator]: () => iter }) frames.push(f)

  const matchItems = frames.filter((f) => f.type === 'matches').flatMap((f) => f.items)
  assert.deepEqual(
    matchItems.map((i) => i.sessionId).sort(),
    ['l-hit', VA('a-hit'), VB('b-hit')].sort(),
  )
  assert.deepEqual(
    matchItems.find((i) => i.sessionId === VB('b-hit')),
    { sessionId: VB('b-hit'), title: 'Legacy B', snippet: 'hit from B', field: 'response', highlights: [] },
  )
  assert.deepEqual(frames[frames.length - 1], {
    type: 'done',
    hasMore: true,
    available: true,
    complete: false,
    progress: { state: 'indexing' },
  })
  assert.equal(handle.diagnostics().recentFailures.some((f) => f.endpoint === 'session/searchStream' && f.code === 'offline'), true)
})

test('0.4.0-alpha.2 session/searchStream pool: invalidates archived cache when workspace/follow ends while online', async (t) => {
  let serverBArchived = []
  let wsBOpenCount = 0
  let onDemandB = false
  const wsBStreams = []
  const relayB = createMultiRelay(SID_B)
  const origOpenB = relayB.openStream.bind(relayB)
  relayB.openStream = (namespace, method, args, signal) => {
    if (namespace === 'session' && method === 'searchStream') {
      relayB.streams.push({ namespace, method, args, signal })
      return (async function* () {
        throw new RelayError('forbidden-method', 'old server', 403)
      })()
    }
    if (namespace === 'workspace' && method === 'follow') {
      wsBOpenCount += 1
      if (onDemandB) {
        const snapshotIds = [...serverBArchived]
        return (async function* () {
          yield { type: 'baseline', value: { items: [], archivedSessionIds: snapshotIds, pinnedSessionIds: [] } }
          await new Promise((resolve) => {
            if (signal?.aborted) resolve()
            else signal?.addEventListener('abort', resolve, { once: true })
          })
        })()
      }
      const stream = origOpenB(namespace, method, args, signal)
      wsBStreams.push(relayB.streams[relayB.streams.length - 1])
      return stream
    }
    return origOpenB(namespace, method, args, signal)
  }
  relayB.invokeValues['session/search'] = {
    items: [
      { sessionId: 'b-active', title: 'B Active', snippet: 'hit' },
      { sessionId: 'b-arch', title: 'B Archived', snippet: 'hit' },
    ],
    hasMore: false,
  }

  const pool = createFakePool([makeEntry(SID_B, 'B', relayB)])
  const localWsGate = createGate(undefined)
  const gateway = new FakeTypertGateway({
    stream: {
      'session/searchStream': [
        { type: 'done', hasMore: false, available: true, complete: true },
      ],
    },
  })
  const origGwOpen = gateway.openWireStream.bind(gateway)
  gateway.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
    if (endpoint === 'workspace/follow') return localWsGate.iterable
    return origGwOpen(endpoint, payload, uplink, peer, legSignal, control)
  }
  const { handle } = installPool(gateway, pool)
  t.after(() => handle.uninstall())

  const searchB = async (archived) => {
    const frames = []
    for await (const f of await gateway.wireStream.open(
      'session/searchStream',
      { args: { request: { query: 'hit', archived } } },
      undefined,
      undefined,
      undefined,
    )) {
      frames.push(f)
    }
    return frames
      .filter((f) => f.type === 'matches')
      .flatMap((f) => f.items.map((item) => item.sessionId))
      .filter((id) => id.startsWith(`zr~${SID_B}~`))
  }

  const wsStream = await gateway.wireStream.open('workspace/follow', { args: {} }, undefined, undefined, undefined)
  const wsIter = wsStream[Symbol.asyncIterator]()
  const wsFirst = wsIter.next()
  await waitFor(() => wsBStreams.length >= 1, { timeoutMs: 2000, intervalMs: 5 })
  localWsGate.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
  await wsFirst
  wsBStreams[0].gate.push({
    type: 'baseline',
    value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] },
  })
  await readSome(wsIter, 1)
  assert.equal(wsBOpenCount, 1)

  assert.deepEqual(await searchB('only'), [])
  assert.equal(wsBOpenCount, 1)

  await wsIter.return()
  assert.equal(relayB.state, 'online')

  serverBArchived = ['b-arch']
  onDemandB = true
  assert.deepEqual(await searchB('only'), [VB('b-arch')])
  assert.equal(wsBOpenCount, 2, 'closing pool workspace/follow invalidates server archived cache immediately')
  assert.deepEqual(await searchB('exclude'), [VB('b-active')])
  assert.equal(wsBOpenCount, 3)
})

test('pool remote default model: per-server cold-start single-flight, asOfSeq>=0 across follow/list/control, and isolated fail-closed recovery', async (t) => {
  const defaultA = { provider: 'openai-a', model: 'gpt-a', reasoningEffort: 'high' }
  const defaultB = { provider: 'claude-b', model: 'sonnet-b', reasoningEffort: 'medium' }
  const expectedA = { provider: VA('openai-a'), model: 'gpt-a', reasoningEffort: 'high' }
  const expectedB = { provider: VB('claude-b'), model: 'sonnet-b', reasoningEffort: 'medium' }
  const settledA = { lastUsed: { provider: 'codex-a', model: 'sol-a' }, next: null }
  const expectedSettledA = { lastUsed: { provider: VA('codex-a'), model: 'sol-a' }, next: null }

  const relayA = createMultiRelay(SID_A)
  const relayB = createMultiRelay(SID_B)
  let callsA = 0
  let callsB = 0
  let failA = true
  let resolveB
  const origInvokeA = relayA.invoke.bind(relayA)
  relayA.invoke = (ns, method, args, signal) => {
    if ((ns === 'session' && method === 'modelCatalog') || (ns === 'models' && method === 'catalog')) {
      callsA += 1
      if (failA) return Promise.reject(new RelayError('offline', 'A catalog down'))
      return Promise.resolve({
        default: defaultA,
        routableProviders: ['openai-a'],
        groups: [{ id: 'openai-a', name: 'OpenAI A', models: [{ id: 'gpt-a', name: 'GPT A' }] }],
        failures: [],
      })
    }
    return origInvokeA(ns, method, args, signal)
  }
  const origInvokeB = relayB.invoke.bind(relayB)
  relayB.invoke = (ns, method, args, signal) => {
    if ((ns === 'session' && method === 'modelCatalog') || (ns === 'models' && method === 'catalog')) {
      callsB += 1
      return new Promise((resolve) => {
        resolveB = () => resolve({
          default: defaultB,
          routableProviders: ['claude-b'],
          groups: [{ id: 'claude-b', name: 'Claude B', models: [{ id: 'sonnet-b', name: 'Sonnet B' }] }],
          failures: [],
        })
      })
    }
    return origInvokeB(ns, method, args, signal)
  }

  relayA.invokeValues['session/create'] = { sessionId: 'a-blank' }
  relayB.invokeValues['session/create'] = { sessionId: 'b-blank' }
  relayA.invokeValues['session/list'] = {
    items: [
      { sessionId: 'a-blank', updatedAt: 2, projections: { kind: 'sequenced', asOfSeq: 0, values: { modelSelection: { lastUsed: null, next: null } } } },
      { sessionId: 'a-settled', updatedAt: 1, projections: { kind: 'sequenced', asOfSeq: 3, values: { modelSelection: settledA } } },
    ],
  }
  relayB.invokeValues['session/list'] = {
    items: [
      { sessionId: 'b-blank', updatedAt: 2, projections: { kind: 'sequenced', asOfSeq: 0, values: { modelSelection: { lastUsed: null, next: null } } } },
    ],
  }

  const pool = bothPool(relayA, relayB)
  const { gateway, localGate } = createMergeGateway()
  gateway.spec.rpc = { 'session/list': { ok: true, value: { items: [] } } }
  const handle = installIntercept({ raw: gateway, pool, prewarm: false })
  t.after(() => {
    localGate.finish()
    handle.uninstall()
  })

  const controlStream = await gateway.wireTap('session/control', { args: {} }, undefined, gateway.operatorPeer(), undefined, {})
  const controlIter = controlStream[Symbol.asyncIterator]()
  localGate.push({ type: 'baseline', value: { projections: {} } })
  const [localBase] = await readSome(controlIter, 1)
  assert.equal(localBase.type, 'baseline')
  await waitFor(() => relayA.streams.length >= 1 && relayB.streams.length >= 1, { timeoutMs: 2000, intervalMs: 5 })

  const createB = gateway.rpcBridge('session/create', { args: { request: { workspaceId: VB('ws-b') } } }, undefined, undefined)
  const listPromise = gateway.rpcBridge('session/list', { args: { _request: {} } }, undefined, gateway.operatorPeer())
  relayA.streams[0].gate.push({
    type: 'baseline',
    value: {
      projections: {
        'a-blank': { asOfSeq: 0, values: { title: 'A', modelSelection: { lastUsed: null, next: null } } },
        'a-settled': { asOfSeq: 3, values: { modelSelection: settledA } },
      },
    },
  })
  relayB.streams[0].gate.push({
    type: 'baseline',
    value: {
      projections: {
        'b-blank': { asOfSeq: 0, values: { title: 'B', modelSelection: { lastUsed: null, next: null } } },
      },
    },
  })

  setTimeout(() => resolveB?.(), 20)
  const [createdB, listRes, controlFrames] = await Promise.all([createB, listPromise, readSome(controlIter, 4)])
  assert.equal(createdB.ok, true)
  assert.equal(callsB, 1, 'server B must coalesce install, session/create, session/list, and session/control into 1 catalog RPC')

  const rowABlank = listRes.value.items.find((r) => r.sessionId === VA('a-blank'))
  const rowASettled = listRes.value.items.find((r) => r.sessionId === VA('a-settled'))
  const rowBBlank = listRes.value.items.find((r) => r.sessionId === VB('b-blank'))
  assert.equal('modelSelection' in rowABlank.projections.values, false)
  assert.deepEqual(rowASettled.projections.values.modelSelection, expectedSettledA)
  assert.deepEqual(rowBBlank.projections.values.modelSelection, { lastUsed: null, next: expectedB })

  assert.equal(controlFrames.some((f) => f.sessionId === VA('a-blank') && f.key === 'modelSelection'), false)
  assert.deepEqual(controlFrames.find((f) => f.sessionId === VA('a-settled') && f.key === 'modelSelection')?.value, expectedSettledA)
  assert.deepEqual(controlFrames.find((f) => f.sessionId === VB('b-blank') && f.key === 'modelSelection')?.value, { lastUsed: null, next: expectedB })

  failA = false
  relayA.invokeValues['session/projections'] = { asOfSeq: 0, values: { modelSelection: { lastUsed: null, next: null } } }
  const projA = await gateway.rpcBridge('session/projections', { args: { request: { sessionId: VA('a-blank') } } }, undefined, undefined)
  assert.deepEqual(projA.value.values.modelSelection, { lastUsed: null, next: expectedA })
  assert.ok(callsA >= 2)

  await controlIter.return?.(undefined)
})

test('pool server-assisted catalog invalidation refreshes only server A to B while leaving server B cached default untouched', async (t) => {
  const defaultA1 = { provider: 'openai-a', model: 'gpt-a-1', reasoningEffort: 'high' }
  const defaultA2 = { provider: 'claude-a', model: 'sonnet-a-2', reasoningEffort: 'medium' }
  const defaultB = { provider: 'deepseek-b', model: 'r1-b', reasoningEffort: 'low' }
  const expectedA1 = { provider: VA('openai-a'), model: 'gpt-a-1', reasoningEffort: 'high' }
  const expectedA2 = { provider: VA('claude-a'), model: 'sonnet-a-2', reasoningEffort: 'medium' }
  const expectedB = { provider: VB('deepseek-b'), model: 'r1-b', reasoningEffort: 'low' }
  const makeCatalog = (def) => ({
    default: def,
    routableProviders: [def.provider],
    groups: [{ id: def.provider, name: def.provider, models: [{ id: def.model, name: def.model }] }],
    failures: [],
  })

  const relayA = createMultiRelay(SID_A)
  const relayB = createMultiRelay(SID_B)
  let currentA = defaultA1
  let callsA = 0
  let callsB = 0
  const origInvokeA = relayA.invoke.bind(relayA)
  relayA.invoke = (ns, method, args, signal) => {
    if ((ns === 'session' && method === 'modelCatalog') || (ns === 'models' && method === 'catalog')) {
      callsA += 1
      return Promise.resolve(makeCatalog(currentA))
    }
    return origInvokeA(ns, method, args, signal)
  }
  const origInvokeB = relayB.invoke.bind(relayB)
  relayB.invoke = (ns, method, args, signal) => {
    if ((ns === 'session' && method === 'modelCatalog') || (ns === 'models' && method === 'catalog')) {
      callsB += 1
      return Promise.resolve(makeCatalog(defaultB))
    }
    return origInvokeB(ns, method, args, signal)
  }
  relayA.invokeValues['session/projections'] = { asOfSeq: -1, values: { modelSelection: { lastUsed: null, next: null } } }
  relayB.invokeValues['session/projections'] = { asOfSeq: -1, values: { modelSelection: { lastUsed: null, next: null } } }
  relayA.invokeValues['session/list'] = { items: [] }
  relayB.invokeValues['session/list'] = { items: [] }

  const pool = bothPool(relayA, relayB)
  const { gateway, localGate } = createMergeGateway()
  const handle = installIntercept({ raw: gateway, pool, prewarm: false })
  const stream = await gateway.wireTap('$events', { args: {} }, undefined, undefined, undefined, { signal: undefined })
  const iterator = stream[Symbol.asyncIterator]()
  t.after(async () => {
    await iterator.return?.(undefined)
    localGate.finish()
    handle.uninstall()
  })

  localGate.push({ type: 'ready' })
  const [ready, initialRefresh] = await readSome(iterator, 2)
  assert.equal(ready.type, 'ready')
  assert.deepEqual(initialRefresh, { type: 'emit', event: 'llm/adapters-updated', args: [] })
  await waitFor(() => relayA.streams.some((s) => s.namespace === '$zr') && relayB.streams.some((s) => s.namespace === '$zr'), {
    timeoutMs: 2000,
    intervalMs: 5,
  })
  await waitFor(() => callsA === 1 && callsB === 1, { timeoutMs: 2000, intervalMs: 5 })

  const projABefore = await gateway.rpcBridge('session/projections', { args: { request: { sessionId: VA('s-a') } } }, undefined, undefined)
  const projBBefore = await gateway.rpcBridge('session/projections', { args: { request: { sessionId: VB('s-b') } } }, undefined, undefined)
  assert.deepEqual(projABefore.value.values.modelSelection, { lastUsed: null, next: expectedA1 })
  assert.deepEqual(projBBefore.value.values.modelSelection, { lastUsed: null, next: expectedB })
  assert.equal(callsA, 1)
  assert.equal(callsB, 1)

  currentA = defaultA2
  const legA = relayA.streams.find((s) => s.namespace === '$zr')
  legA.gate.push({ type: 'emit', event: 'llm/adapters-updated', args: [] })
  const [invRefresh] = await readSome(iterator, 1)
  assert.deepEqual(invRefresh, { type: 'emit', event: 'llm/adapters-updated', args: [] })

  localGate.push({ type: 'emit', event: 'commands/change', args: [] })
  const [marker] = await readSome(iterator, 1)
  assert.deepEqual(marker, { type: 'emit', event: 'commands/change', args: [] })

  const projAAfter = await gateway.rpcBridge('session/projections', { args: { request: { sessionId: VA('s-a') } } }, undefined, undefined)
  const projBAfter = await gateway.rpcBridge('session/projections', { args: { request: { sessionId: VB('s-b') } } }, undefined, undefined)
  assert.deepEqual(projAAfter.value.values.modelSelection, { lastUsed: null, next: expectedA2 })
  assert.deepEqual(projBAfter.value.values.modelSelection, { lastUsed: null, next: expectedB })
  assert.equal(callsA, 2, 'server A catalog should refresh once on invalidation')
  assert.equal(callsB, 1, 'server B cached catalog must remain untouched')
})

test('pool reconnect catalog refresh timeout fails closed without falling back to pre-offline default and failed refresh retries on next read', async (t) => {
  const defaultA1 = { provider: 'openai-a', model: 'gpt-a-1', reasoningEffort: 'high' }
  const defaultA2 = { provider: 'claude-a', model: 'sonnet-a-2', reasoningEffort: 'medium' }
  const defaultB = { provider: 'deepseek-b', model: 'r1-b', reasoningEffort: 'low' }
  const expectedA1 = { provider: VA('openai-a'), model: 'gpt-a-1', reasoningEffort: 'high' }
  const expectedA2 = { provider: VA('claude-a'), model: 'sonnet-a-2', reasoningEffort: 'medium' }
  const expectedB = { provider: VB('deepseek-b'), model: 'r1-b', reasoningEffort: 'low' }
  const makeCatalog = (def) => ({
    default: def,
    routableProviders: [def.provider],
    groups: [{ id: def.provider, name: def.provider, models: [{ id: def.model, name: def.model }] }],
    failures: [],
  })

  const relayA = createMultiRelay(SID_A)
  const relayB = createMultiRelay(SID_B)
  let callsA = 0
  let rejectReconnectA
  const origInvokeA = relayA.invoke.bind(relayA)
  relayA.invoke = (ns, method, args, signal) => {
    if ((ns === 'session' && method === 'modelCatalog') || (ns === 'models' && method === 'catalog')) {
      callsA += 1
      if (callsA === 1) return Promise.resolve(makeCatalog(defaultA1))
      if (callsA === 2) {
        return new Promise((_resolve, reject) => {
          rejectReconnectA = reject
        })
      }
      return Promise.resolve(makeCatalog(defaultA2))
    }
    return origInvokeA(ns, method, args, signal)
  }
  relayB.invokeValues['session/modelCatalog'] = makeCatalog(defaultB)
  relayA.invokeValues['session/projections'] = { asOfSeq: -1, values: { modelSelection: { lastUsed: null, next: null } } }
  relayB.invokeValues['session/projections'] = { asOfSeq: -1, values: { modelSelection: { lastUsed: null, next: null } } }

  const pool = bothPool(relayA, relayB)
  const gateway = new FakeTypertGateway({
    rpc: { 'session/modelCatalog': { ok: true, value: { groups: [], routableProviders: [] } } },
  })
  const refClock = {
    now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h),
    random: () => 0.5,
  }
  const handle = installIntercept({ raw: gateway, pool, clock: refClock, prewarm: false, remoteCatalogWaitMs: 25 })
  t.after(() => handle.uninstall())
  await waitFor(() => callsA === 1, { timeoutMs: 2000, intervalMs: 5 })

  const beforeA = await gateway.rpcBridge('session/projections', { args: { request: { sessionId: VA('s-a-1') } } }, undefined, undefined)
  assert.deepEqual(beforeA.value.values.modelSelection, { lastUsed: null, next: expectedA1 })

  relayA.transition('offline')
  relayA.transition('online')
  await waitFor(() => typeof rejectReconnectA === 'function', { timeoutMs: 2000, intervalMs: 5 })
  assert.equal(callsA, 2)

  const timedOutA = await gateway.rpcBridge('session/projections', { args: { request: { sessionId: VA('s-a-2') } } }, undefined, undefined)
  assert.equal('modelSelection' in timedOutA.value.values, false)
  const projB = await gateway.rpcBridge('session/projections', { args: { request: { sessionId: VB('s-b-1') } } }, undefined, undefined)
  assert.deepEqual(projB.value.values.modelSelection, { lastUsed: null, next: expectedB })

  rejectReconnectA(new RelayError('offline', 'reconnect catalog failed'))
  await new Promise((resolve) => setImmediate(resolve))

  const retriedA = await gateway.rpcBridge('session/projections', { args: { request: { sessionId: VA('s-a-3') } } }, undefined, undefined)
  assert.equal(callsA, 3)
  assert.deepEqual(retriedA.value.values.modelSelection, { lastUsed: null, next: expectedA2 })
})

test('pool session/list re-filters workspace-removed sessions after awaiting in-flight catalog and does not re-record their cwd', async (t) => {
  const defaultA = { provider: 'openai-a', model: 'gpt-a', reasoningEffort: 'high' }
  const expectedA = { provider: VA('openai-a'), model: 'gpt-a', reasoningEffort: 'high' }
  const relayA = createMultiRelay(SID_A)
  let resolveCatalogA
  let listAReturned = false
  const origInvokeA = relayA.invoke.bind(relayA)
  relayA.invoke = (ns, method, args, signal) => {
    if ((ns === 'session' && method === 'modelCatalog') || (ns === 'models' && method === 'catalog')) {
      return new Promise((resolve) => {
        resolveCatalogA = () => resolve({
          default: defaultA,
          routableProviders: ['openai-a'],
          groups: [{ id: 'openai-a', name: 'OpenAI A', models: [{ id: 'gpt-a', name: 'GPT A' }] }],
          failures: [],
        })
      })
    }
    if (ns === 'session' && method === 'list') {
      listAReturned = true
      return Promise.resolve({
        items: [
          {
            sessionId: 'session-a',
            cwd: '/srv/a/w1',
            updatedAt: 2,
            projections: { kind: 'sequenced', asOfSeq: 0, values: { modelSelection: { lastUsed: null, next: null } } },
          },
          {
            sessionId: 'session-c',
            cwd: '/srv/a/w2',
            updatedAt: 1,
            projections: { kind: 'sequenced', asOfSeq: 0, values: { modelSelection: { lastUsed: null, next: null } } },
          },
        ],
      })
    }
    return origInvokeA(ns, method, args, signal)
  }

  const pool = createFakePool([makeEntry(SID_A, 'MacBook-1', relayA)])
  const { gateway, localGate } = createMergeGateway()
  gateway.spec.rpc = { 'session/list': { ok: true, value: { items: [] } } }
  const handle = installIntercept({ raw: gateway, pool, prewarm: false })
  const controller = new AbortController()
  t.after(() => {
    controller.abort()
    localGate.finish()
    handle.uninstall()
  })

  const wsIter = (await gateway.wireTap(
    'workspace/follow',
    { args: {} },
    undefined,
    gateway.operatorPeer(),
    controller.signal,
    { signal: controller.signal },
  ))[Symbol.asyncIterator]()
  localGate.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
  await readSome(wsIter, 1)
  await waitFor(() => relayA.streams.length >= 1 && typeof resolveCatalogA === 'function', { timeoutMs: 2000, intervalMs: 5 })
  relayA.streams[0].gate.push({
    type: 'baseline',
    value: {
      items: [
        { workspaceId: 'w-1', path: '/srv/a/w1', title: 'One', sessionIds: ['session-a'] },
        { workspaceId: 'w-2', path: '/srv/a/w2', title: 'Two', sessionIds: ['session-c'] },
      ],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  })
  await readSome(wsIter, 5)

  const listPromise = gateway.rpcBridge('session/list', { args: { _request: {} } }, undefined, gateway.operatorPeer())
  await waitFor(() => listAReturned, { timeoutMs: 2000, intervalMs: 5 })
  await new Promise((resolve) => setImmediate(resolve))

  relayA.streams[0].gate.push({ type: 'remove', workspaceId: 'w-1' })
  const [removeFrame] = await readSome(wsIter, 1)
  assert.deepEqual(removeFrame, { type: 'remove', workspaceId: VA('w-1') })

  resolveCatalogA()
  const listRes = await listPromise
  assert.equal(listRes.ok, true)
  assert.deepEqual(
    listRes.value.items.map((item) => item.sessionId),
    [VA('session-c')],
  )
  assert.deepEqual(listRes.value.items[0].projections.values.modelSelection, { lastUsed: null, next: expectedA })
  assert.equal(handle.resolveRemoteFileScope('/srv/a/w1/file.ts'), undefined)
  assert.equal(handle.resolveRemoteFileScope('/srv/a/w2/file.ts')?.sessionId, 'session-c')
})

test('pool mergedModelCatalogCall preserves catalog slot of server mounted while catalog call is in flight', async (t) => {
  const defaultA = { provider: 'openai-a', model: 'gpt-a', reasoningEffort: 'high' }
  const defaultB = { provider: 'claude-b', model: 'sonnet-b', reasoningEffort: 'medium' }
  const expectedB = { provider: VB('claude-b'), model: 'sonnet-b', reasoningEffort: 'medium' }
  const makeCatalog = (def) => ({
    default: def,
    routableProviders: [def.provider],
    groups: [{ id: def.provider, name: def.provider, models: [{ id: def.model, name: def.model }] }],
    failures: [],
  })

  const relayA = createMultiRelay(SID_A)
  let callsA = 0
  let resolveRouteA
  const origInvokeA = relayA.invoke.bind(relayA)
  relayA.invoke = (ns, method, args, signal) => {
    if ((ns === 'session' && method === 'modelCatalog') || (ns === 'models' && method === 'catalog')) {
      callsA += 1
      if (callsA === 1) return Promise.resolve(makeCatalog(defaultA))
      return new Promise((resolve) => {
        resolveRouteA = () => resolve(makeCatalog(defaultA))
      })
    }
    return origInvokeA(ns, method, args, signal)
  }

  const relayB = createMultiRelay(SID_B)
  let callsB = 0
  const origInvokeB = relayB.invoke.bind(relayB)
  relayB.invoke = (ns, method, args, signal) => {
    if ((ns === 'session' && method === 'modelCatalog') || (ns === 'models' && method === 'catalog')) {
      callsB += 1
      return Promise.resolve(makeCatalog(defaultB))
    }
    return origInvokeB(ns, method, args, signal)
  }
  relayB.invokeValues['session/projections'] = { asOfSeq: -1, values: { modelSelection: { lastUsed: null, next: null } } }

  const pool = createFakePool([makeEntry(SID_A, 'MacBook-1', relayA)])
  const gateway = new FakeTypertGateway({
    rpc: { 'session/modelCatalog': { ok: true, value: { groups: [], routableProviders: [] } } },
  })
  const handle = installIntercept({ raw: gateway, pool, prewarm: false })
  t.after(() => handle.uninstall())
  await waitFor(() => callsA === 1, { timeoutMs: 2000, intervalMs: 5 })

  const catalogAPromise = gateway.rpcBridge('session/modelCatalog', { args: {} }, undefined, gateway.operatorPeer())
  await waitFor(() => typeof resolveRouteA === 'function', { timeoutMs: 2000, intervalMs: 5 })

  pool.add(makeEntry(SID_B, 'MacBook-2', relayB))
  handle.notePoolEvent()
  await waitFor(() => callsB === 1, { timeoutMs: 2000, intervalMs: 5 })
  await new Promise((resolve) => setImmediate(resolve))

  resolveRouteA()
  const catalogRes = await catalogAPromise
  assert.equal(catalogRes.ok, true)

  const projB = await gateway.rpcBridge(
    'session/projections',
    { args: { request: { sessionId: VB('s-b-mounted') } } },
    undefined,
    undefined,
  )
  assert.deepEqual(projB.value.values.modelSelection, { lastUsed: null, next: expectedB })
  assert.equal(callsB, 1)
})

test('virtual-offline cached session/follow omits stale default so both offline-visited and idle tabs converge to B online', async (t) => {
  class ProjectionValueStore {
    constructor() {
      this.rows = new Map()
    }
    get(key) {
      return this.rows.get(key)?.value
    }
    apply(key, value, seq) {
      const row = this.rows.get(key)
      if (row?.kind === 'sequenced' && seq <= row.seq) return
      this.rows.set(key, { kind: 'sequenced', value, seq })
    }
    seed(baseline) {
      for (const [key, row] of this.rows) {
        if (row.kind === 'cached') this.rows.delete(key)
      }
      for (const key of Object.keys(baseline.values)) {
        this.apply(key, baseline.values[key], baseline.asOfSeq)
      }
      for (const [key, row] of this.rows) {
        if (Object.hasOwn(baseline.values, key)) continue
        if (row.kind === 'sequenced' && row.seq > baseline.asOfSeq) continue
        this.rows.delete(key)
      }
    }
  }

  const defaultA = { provider: 'remote-openai', model: 'gpt-remote-a', reasoningEffort: 'high' }
  const defaultB = { provider: 'remote-claude', model: 'claude-remote-b', reasoningEffort: 'medium' }
  const expectedA = { provider: VA('remote-openai'), model: 'gpt-remote-a', reasoningEffort: 'high' }
  const expectedB = { provider: VA('remote-claude'), model: 'claude-remote-b', reasoningEffort: 'medium' }
  const makeCatalog = (def) => ({
    default: def,
    routableProviders: [def.provider],
    groups: [{ id: def.provider, name: def.provider, models: [{ id: def.model, name: def.model }] }],
    failures: [],
  })

  let activeDefault = defaultA
  const wireRelay = (relay) => {
    relay.catalogCalls = 0
    const origInvoke = relay.invoke.bind(relay)
    relay.invoke = (ns, method, args, signal) => {
      if ((ns === 'session' && method === 'modelCatalog') || (ns === 'models' && method === 'catalog')) {
        relay.catalogCalls += 1
        return Promise.resolve(makeCatalog(activeDefault))
      }
      return origInvoke(ns, method, args, signal)
    }
    return relay
  }

  const relayA1 = wireRelay(createMultiRelay(SID_A))
  const pool = createFakePool([makeEntry(SID_A, 'NodeA', relayA1)])
  const gateway = new FakeTypertGateway({
    rpc: { 'session/modelCatalog': { ok: true, value: { groups: [], routableProviders: [] } } },
  })
  const handle = installIntercept({ raw: gateway, pool, prewarm: false })
  t.after(() => handle.uninstall())

  await waitFor(() => relayA1.catalogCalls >= 1, { timeoutMs: 2000, intervalMs: 5 })
  await new Promise((resolve) => setImmediate(resolve))

  const rawSessionId = 's-offline-reset'
  const virtualId = VA(rawSessionId)
  const rawSnap = {
    type: 'snapshot',
    header: { version: 4, id: rawSessionId, cwd: '/srv/ws' },
    cursor: 1,
    records: [],
    hasMore: false,
    projections: {
      kind: 'sequenced',
      asOfSeq: 0,
      values: { agentPreset: 'default', modelSelection: { lastUsed: null, next: null } },
    },
  }
  const peer1 = { id: 'tab-1' }
  const peer2 = { id: 'tab-2' }
  const store1 = new ProjectionValueStore()
  const store2 = new ProjectionValueStore()

  const ac1 = new AbortController()
  const tab1Open = (await gateway.wireTap(
    'session/follow',
    { args: { request: { address: { kind: 'session', sessionId: virtualId } } } },
    undefined,
    peer1,
    ac1.signal,
    { signal: ac1.signal },
  ))[Symbol.asyncIterator]()
  await waitFor(() => relayA1.streams.length >= 1, { timeoutMs: 2000, intervalMs: 5 })
  relayA1.streams[0].gate.push(rawSnap)
  const tab1Snap1 = await tab1Open.next()
  assert.equal(tab1Snap1.done, false)
  store1.seed({ asOfSeq: tab1Snap1.value.projections.asOfSeq, values: tab1Snap1.value.projections.values })
  assert.deepEqual(store1.get('modelSelection'), { lastUsed: null, next: expectedA })
  ac1.abort()
  await tab1Open.return?.()

  const ac2 = new AbortController()
  const tab2Open = (await gateway.wireTap(
    'session/follow',
    { args: { request: { address: { kind: 'session', sessionId: virtualId } } } },
    undefined,
    peer2,
    ac2.signal,
    { signal: ac2.signal },
  ))[Symbol.asyncIterator]()
  const tab2Snap1 = await tab2Open.next()
  assert.equal(tab2Snap1.done, false)
  store2.seed({ asOfSeq: tab2Snap1.value.projections.asOfSeq, values: tab2Snap1.value.projections.values })
  assert.deepEqual(store2.get('modelSelection'), { lastUsed: null, next: expectedA })
  ac2.abort()
  await tab2Open.return?.()

  activeDefault = defaultB
  const refreshRes = await gateway.rpcBridge('session/modelCatalog', { args: {} }, undefined, peer1)
  assert.equal(refreshRes.ok, true)

  pool.remove(`entry-${SID_A}`)
  handle.notePoolEvent({ transientOfflineServerId: SID_A })

  const offlineAc = new AbortController()
  const tab1Offline = (await gateway.wireTap(
    'session/follow',
    { args: { request: { address: { kind: 'session', sessionId: virtualId } } } },
    undefined,
    peer1,
    offlineAc.signal,
    { signal: offlineAc.signal },
  ))[Symbol.asyncIterator]()
  const tab1OfflineSnap = await tab1Offline.next()
  assert.equal(tab1OfflineSnap.done, false)
  store1.seed({
    asOfSeq: tab1OfflineSnap.value.projections.asOfSeq,
    values: tab1OfflineSnap.value.projections.values,
  })
  assert.equal('modelSelection' in tab1OfflineSnap.value.projections.values, false)
  assert.equal(store1.get('modelSelection'), undefined)
  offlineAc.abort()
  await tab1Offline.return?.()

  const relayA2 = wireRelay(createMultiRelay(SID_A))
  pool.add(makeEntry(SID_A, 'NodeA', relayA2))
  handle.notePoolEvent()
  await waitFor(() => relayA2.catalogCalls >= 1, { timeoutMs: 2000, intervalMs: 5 })
  await new Promise((resolve) => setImmediate(resolve))

  const reopenToConverge = async (peer, store, label) => {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const ac = new AbortController()
      const iter = (await gateway.wireTap(
        'session/follow',
        { args: { request: { address: { kind: 'session', sessionId: virtualId } } } },
        undefined,
        peer,
        ac.signal,
        { signal: ac.signal },
      ))[Symbol.asyncIterator]()
      const snap = await iter.next()
      assert.equal(snap.done, false, `${label} attempt ${attempt}`)
      store.seed({ asOfSeq: snap.value.projections.asOfSeq, values: snap.value.projections.values })
      if (store.get('modelSelection')?.next?.model === expectedB.model) {
        ac.abort()
        await iter.return?.()
        return
      }
      assert.equal((await iter.next()).done, true, `${label} attempt ${attempt} reset closes cleanly`)
    }
    assert.deepEqual(store.get('modelSelection'), { lastUsed: null, next: expectedB }, label)
  }

  await reopenToConverge(peer1, store1, 'tab 1 online recovery')
  assert.deepEqual(store1.get('modelSelection'), { lastUsed: null, next: expectedB })

  await reopenToConverge(peer2, store2, 'tab 2 online recovery')
  assert.deepEqual(store2.get('modelSelection'), { lastUsed: null, next: expectedB })
})
