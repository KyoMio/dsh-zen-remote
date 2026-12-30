'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { installIntercept, rewriteFrame, rewriteResult } = require('../lib/intercept.js')
const { createSessionHistoryCache } = require('../lib/session-history-cache.js')
const {
  createControlMerger,
  mergeSessionList,
  sessionSummaryAddedFrames,
  virtualizeProjectionValue,
  virtualizeProjectionValues,
  rewriteRemoteProjectionValue,
  isUnselectedModelSelection,
} = require('../lib/merge-streams.js')
const { toVirtual } = require('../lib/virtual-id.js')
const {
  FakeTypertGateway,
  createGate,
  createMergeGateway,
  readSome,
  flushAsync,
  waitForStream,
} = require('./helpers/intercept-harness.cjs')

const SID_A = 'aaa11111'
const SID_B = 'bbb22222'
const DEFAULT_A = { provider: 'deepseek-a', model: 'deepseek-chat', reasoningEffort: 'high' }
const DEFAULT_B = { provider: 'openai-b', model: 'gpt-5', reasoningEffort: 'medium' }
const EXPECTED_DEFAULT_A = {
  provider: toVirtual(SID_A, DEFAULT_A.provider),
  model: DEFAULT_A.model,
  reasoningEffort: DEFAULT_A.reasoningEffort,
}
const EXPECTED_DEFAULT_B = {
  provider: toVirtual(SID_B, DEFAULT_B.provider),
  model: DEFAULT_B.model,
  reasoningEffort: DEFAULT_B.reasoningEffort,
}
const RAW_UNSELECTED = Object.freeze({ lastUsed: null, next: null })
const SETTLED_SELECTION = Object.freeze({
  lastUsed: { provider: 'codex', model: 'sol' },
  next: null,
})

function isRawUnselected(val) {
  return val !== null && typeof val === 'object' && val.lastUsed === null && val.next === null
}

function assertNoRawUnselectedAnywhere(root, label) {
  const seen = new Set()
  const walk = (node, path) => {
    if (node === null || typeof node !== 'object') return
    if (seen.has(node)) return
    seen.add(node)
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) walk(node[i], `${path}[${i}]`)
      return
    }
    if (Object.prototype.hasOwnProperty.call(node, 'modelSelection') && isRawUnselected(node.modelSelection)) {
      assert.fail(`${label}: raw unselected modelSelection leaked at ${path}.modelSelection`)
    }
    if (node.key === 'modelSelection' && (isRawUnselected(node.value) || isRawUnselected(node.val))) {
      assert.fail(`${label}: raw unselected modelSelection leaked at ${path}`)
    }
    for (const key of Object.keys(node)) {
      walk(node[key], `${path}.${key}`)
    }
  }
  walk(root, '$')
}

function createDeferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createMatrixRelay(serverId, serverName, catalogMode, defaultModel) {
  const listeners = new Set()
  let catalogDeferred = catalogMode === 'cold-start-pending' ? createDeferred() : null
  const relay = {
    serverId,
    state: 'online',
    compat: undefined,
    handshakeInfo: {
      relayProtocol: 1,
      serverId,
      serverName,
      dshVersion: '0.4.0-rc.1',
      fingerprints: {},
      capabilities: ['models-catalog-v2'],
    },
    invokes: [],
    streams: [],
    invokeHandlers: {},
    streamHandlers: {},
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    transition(state) {
      relay.state = state
      for (const listener of [...listeners]) listener(state)
    },
    releaseCatalog() {
      if (catalogDeferred !== null) {
        const d = catalogDeferred
        catalogDeferred = null
        d.resolve({
          groups: [{ id: defaultModel.provider, name: `${serverName} Group` }],
          routableProviders: [defaultModel.provider],
          default: defaultModel,
          failures: [],
        })
      }
    },
    invoke(namespace, method, args, signal) {
      const endpoint = `${namespace}/${method}`
      relay.invokes.push({ namespace, method, args, signal })
      if (endpoint === 'models/catalog' || endpoint === 'session/modelCatalog') {
        if (catalogMode === 'resolved') {
          return Promise.resolve({
            groups: [{ id: defaultModel.provider, name: `${serverName} Group` }],
            routableProviders: [defaultModel.provider],
            default: defaultModel,
            failures: [],
          })
        }
        if (catalogMode === 'cold-start-pending') {
          if (catalogDeferred !== null) return catalogDeferred.promise
          return Promise.resolve({
            groups: [{ id: defaultModel.provider, name: `${serverName} Group` }],
            routableProviders: [defaultModel.provider],
            default: defaultModel,
            failures: [],
          })
        }
        return Promise.resolve({ groups: [], routableProviders: [], failures: [] })
      }
      const handler = relay.invokeHandlers[endpoint]
      if (typeof handler === 'function') return Promise.resolve(handler(args, signal))
      if (handler !== undefined) return Promise.resolve(handler)
      return Promise.resolve({ items: [] })
    },
    postEventResult() {
      return Promise.resolve(undefined)
    },
    openStream(namespace, method, args, signal) {
      const endpoint = `${namespace}/${method}`
      const handler = relay.streamHandlers[endpoint]
      if (typeof handler === 'function') return handler(args, signal)
      const gate = createGate(signal)
      relay.streams.push({ namespace, method, args, gate, get aborted() { return signal?.aborted === true } })
      return gate.iterable
    },
  }
  return relay
}

function createFakePool(entries) {
  const views = [...entries]
  return {
    entries: () => views.map((v) => ({ ...v })),
    getByServerId: (serverId) => {
      const found = views.find((v) => v.serverId === serverId)
      return found === undefined ? undefined : { ...found }
    },
  }
}

function setupEnvironment(t, topology, catalogMode, opts = {}) {
  const gateway = opts.mergeGateway
    ? createMergeGateway().gateway
    : new FakeTypertGateway({
        rpc: {
          'session/list': { ok: true, value: { items: [] } },
          'models/catalog': { ok: true, value: { groups: [], routableProviders: [], default: { provider: 'local', model: 'local-m' }, failures: [] } },
        },
      })
  const localGate = opts.mergeGateway ? createGate(undefined) : null
  if (opts.mergeGateway) {
    gateway.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
      gateway.streamCalls.push({ endpoint, payload, uplink, peer, signal: legSignal, control })
      return localGate.iterable
    }
  }

  const relayA = createMatrixRelay(SID_A, 'ServerA', catalogMode, DEFAULT_A)
  const relayB = topology === 'RelayPool'
    ? createMatrixRelay(SID_B, 'ServerB', catalogMode, DEFAULT_B)
    : null
  const historyCache = opts.historyCache ? createSessionHistoryCache() : false

  const installOpts = topology === 'RelayPool'
    ? {
        raw: gateway,
        pool: createFakePool([
          { entryId: 'e-a', serverUrl: 'http://a.test:3088', serverId: SID_A, serverName: 'ServerA', displayName: 'ServerA', client: relayA, createdAt: 1 },
          { entryId: 'e-b', serverUrl: 'http://b.test:3088', serverId: SID_B, serverName: 'ServerB', displayName: 'ServerB', client: relayB, createdAt: 2 },
        ]),
        historyCache,
        prewarm: false,
        log: () => {},
      }
    : {
        raw: gateway,
        relay: relayA,
        getServerId: () => SID_A,
        historyCache,
        prewarm: false,
        log: () => {},
      }

  const handle = installIntercept(installOpts)
  t.after(() => {
    localGate?.finish()
    handle.uninstall()
  })

  return {
    gateway,
    localGate,
    relayA,
    relayB,
    historyCache: historyCache || null,
    servers: topology === 'RelayPool'
      ? [
          { serverId: SID_A, relay: relayA, expectedDefault: EXPECTED_DEFAULT_A },
          { serverId: SID_B, relay: relayB, expectedDefault: EXPECTED_DEFAULT_B },
        ]
      : [{ serverId: SID_A, relay: relayA, expectedDefault: EXPECTED_DEFAULT_A }],
    releaseAllCatalogs() {
      relayA.releaseCatalog()
      relayB?.releaseCatalog()
    },
  }
}

test('D8 fail-closed contract: rewriteRemoteProjectionValue and virtualizeProjectionValue never pass through raw unselected modelSelection without default', () => {
  assert.equal(typeof rewriteRemoteProjectionValue, 'function', 'rewriteRemoteProjectionValue must be exported from merge-streams')
  assert.equal(typeof isUnselectedModelSelection, 'function', 'isUnselectedModelSelection must be exported from merge-streams')

  assert.deepEqual(
    rewriteRemoteProjectionValue('modelSelection', RAW_UNSELECTED, SID_A, undefined),
    { kind: 'omit' },
    'unselected modelSelection without default must return { kind: "omit" }',
  )
  assert.deepEqual(
    rewriteRemoteProjectionValue('modelSelection', RAW_UNSELECTED, SID_A, { provider: '', model: 'bad' }),
    { kind: 'omit' },
    'unselected modelSelection with malformed default must fail closed to { kind: "omit" }',
  )
  assert.deepEqual(
    rewriteRemoteProjectionValue('modelSelection', RAW_UNSELECTED, SID_A, DEFAULT_A),
    { kind: 'value', value: { lastUsed: null, next: EXPECTED_DEFAULT_A } },
    'unselected modelSelection with valid default must resolve to virtualized next',
  )
  assert.deepEqual(
    rewriteRemoteProjectionValue('modelSelection', SETTLED_SELECTION, SID_A, undefined),
    { kind: 'value', value: { lastUsed: { provider: toVirtual(SID_A, 'codex'), model: 'sol' }, next: null } },
    'settled modelSelection must never be omitted even without default',
  )

  // virtualizeProjectionValue must also fail closed rather than echoing raw { lastUsed: null, next: null }
  const directMissing = virtualizeProjectionValue('modelSelection', RAW_UNSELECTED, SID_A, undefined)
  assert.equal(isRawUnselected(directMissing), false, 'virtualizeProjectionValue must not silently pass through raw unselected modelSelection')
  assert.equal(directMissing, undefined)

  // virtualizeProjectionValues must omit modelSelection when default is missing and preserve sibling keys
  const omittedMap = virtualizeProjectionValues({ title: 'S1', modelSelection: RAW_UNSELECTED }, SID_A, undefined)
  assert.equal(Object.prototype.hasOwnProperty.call(omittedMap, 'modelSelection'), false)
  assert.equal(omittedMap.title, 'S1')

  // Direct helper checks across asOfSeq = -1, 0, 5
  for (const seq of [-1, 0, 5]) {
    const followOmitted = rewriteFrame(
      'session/follow',
      { type: 'snapshot', header: { id: 's1' }, projections: { kind: 'sequenced', asOfSeq: seq, values: { modelSelection: RAW_UNSELECTED, title: 'T' } } },
      SID_A,
      undefined,
    )
    assertNoRawUnselectedAnywhere(followOmitted, `rewriteFrame(missing, seq=${seq})`)
    assert.equal(Object.prototype.hasOwnProperty.call(followOmitted.projections.values, 'modelSelection'), false)

    const followSeeded = rewriteFrame(
      'session/follow',
      { type: 'snapshot', header: { id: 's1' }, projections: { kind: 'sequenced', asOfSeq: seq, values: { modelSelection: RAW_UNSELECTED, title: 'T' } } },
      SID_A,
      DEFAULT_A,
    )
    assert.deepEqual(followSeeded.projections.values.modelSelection, { lastUsed: null, next: EXPECTED_DEFAULT_A })

    const projOmitted = rewriteResult(
      'session/projections',
      { kind: 'sequenced', asOfSeq: seq, values: { modelSelection: RAW_UNSELECTED, title: 'T' } },
      SID_A,
      undefined,
    )
    assertNoRawUnselectedAnywhere(projOmitted, `rewriteResult(missing, seq=${seq})`)
    assert.equal(Object.prototype.hasOwnProperty.call(projOmitted.values, 'modelSelection'), false)

    const projSeeded = rewriteResult(
      'session/projections',
      { kind: 'sequenced', asOfSeq: seq, values: { modelSelection: RAW_UNSELECTED, title: 'T' } },
      SID_A,
      DEFAULT_A,
    )
    assert.deepEqual(projSeeded.values.modelSelection, { lastUsed: null, next: EXPECTED_DEFAULT_A })
  }

  // sessionSummaryAddedFrames shares mergeSessionList fail-closed semantics
  const summaryOmitted = sessionSummaryAddedFrames(
    { items: [{ sessionId: 's1', projections: { kind: 'sequenced', asOfSeq: 2, values: { modelSelection: RAW_UNSELECTED } } }] },
    SID_A,
    undefined,
  )
  assertNoRawUnselectedAnywhere(summaryOmitted, 'sessionSummaryAddedFrames(missing)')
  assert.equal(Object.prototype.hasOwnProperty.call(summaryOmitted[0].args[0].projections.values, 'modelSelection'), false)

  // createControlMerger baseline & delta fail-closed without default, seeded with default
  const mergerNoDefault = createControlMerger({ serverId: SID_A, getRemoteDefault: () => undefined })
  mergerNoDefault.onLocal({ type: 'baseline', value: { projections: {} } })
  const baseNoDefault = mergerNoDefault.onRemote({
    type: 'baseline',
    value: { projections: { s1: { asOfSeq: 0, values: { modelSelection: RAW_UNSELECTED, title: 'A' } } } },
  })
  assertNoRawUnselectedAnywhere(baseNoDefault, 'control baseline without default')
  assert.equal(baseNoDefault.some((f) => f.key === 'modelSelection'), false)
  assert.equal(baseNoDefault.some((f) => f.key === 'title'), true)

  const deltaNoDefaultLegacy = mergerNoDefault.onRemote({
    type: 'projection',
    sessionId: 's1',
    key: 'modelSelection',
    value: RAW_UNSELECTED,
    seq: 1,
  })
  assert.deepEqual(deltaNoDefaultLegacy, [], 'control legacy delta must omit unselected modelSelection without default')

  const deltaNoDefaultBatched = mergerNoDefault.onRemote({
    type: 'projection',
    sessionId: 's1',
    seq: 2,
    changes: [{ key: 'modelSelection', val: RAW_UNSELECTED }, { key: 'title', val: 'B' }],
  })
  assertNoRawUnselectedAnywhere(deltaNoDefaultBatched, 'control batched delta without default')
  assert.equal(deltaNoDefaultBatched.length, 1)
  assert.equal(deltaNoDefaultBatched[0].key, 'title')
})

for (const topology of ['singleRelay', 'RelayPool']) {
  for (const catalogMode of ['resolved', 'cold-start-pending', 'missing']) {
    test(`D8 matrix [${topology} × ${catalogMode}]: session/list projections & projectionValues across asOfSeq = -1, 0, 5`, async (t) => {
      const env = setupEnvironment(t, topology, catalogMode)
      if (catalogMode === 'resolved') await flushAsync()

      for (const srv of env.servers) {
        srv.relay.invokeHandlers['session/list'] = () => ({
          items: [
            { sessionId: 's-neg', updatedAt: 6, projections: { kind: 'sequenced', asOfSeq: -1, values: { modelSelection: RAW_UNSELECTED, title: 'neg' } } },
            { sessionId: 's-zero', updatedAt: 5, projections: { kind: 'sequenced', asOfSeq: 0, values: { modelSelection: RAW_UNSELECTED, title: 'zero' } } },
            { sessionId: 's-five', updatedAt: 4, projections: { kind: 'sequenced', asOfSeq: 5, values: { modelSelection: RAW_UNSELECTED, title: 'five' } } },
            { sessionId: 's-legacy-blank', updatedAt: 3, blank: true, projectionValues: { modelSelection: RAW_UNSELECTED, title: 'lb' } },
            { sessionId: 's-legacy-nonblank', updatedAt: 2, blank: false, projectionValues: { modelSelection: RAW_UNSELECTED, title: 'lnb' } },
            { sessionId: 's-settled', updatedAt: 1, projections: { kind: 'sequenced', asOfSeq: 5, values: { modelSelection: SETTLED_SELECTION } } },
          ],
        })
      }

      const listPromise = env.gateway.rpcBridge('session/list', { args: { _request: {} } }, undefined, env.gateway.operatorPeer())
      if (catalogMode === 'cold-start-pending') {
        await flushAsync()
        env.releaseAllCatalogs()
      }
      const res = await listPromise
      assert.equal(res.ok, true)
      assertNoRawUnselectedAnywhere(res.value, `session/list [${topology} × ${catalogMode}]`)

      for (const srv of env.servers) {
        const byId = new Map(res.value.items.map((item) => [item.sessionId, item]))
        for (const rawId of ['s-neg', 's-zero', 's-five']) {
          const row = byId.get(toVirtual(srv.serverId, rawId))
          assert.ok(row, `missing row ${rawId} for ${srv.serverId}`)
          if (catalogMode === 'missing') {
            assert.equal(Object.prototype.hasOwnProperty.call(row.projections.values, 'modelSelection'), false)
          } else {
            assert.deepEqual(row.projections.values.modelSelection, { lastUsed: null, next: srv.expectedDefault })
          }
        }
        for (const rawId of ['s-legacy-blank', 's-legacy-nonblank']) {
          const row = byId.get(toVirtual(srv.serverId, rawId))
          assert.ok(row, `missing legacy row ${rawId} for ${srv.serverId}`)
          if (catalogMode === 'missing') {
            assert.equal(Object.prototype.hasOwnProperty.call(row.projectionValues, 'modelSelection'), false)
          } else {
            assert.deepEqual(row.projectionValues.modelSelection, { lastUsed: null, next: srv.expectedDefault })
          }
        }
        const settledRow = byId.get(toVirtual(srv.serverId, 's-settled'))
        assert.deepEqual(settledRow.projections.values.modelSelection, {
          lastUsed: { provider: toVirtual(srv.serverId, 'codex'), model: 'sol' },
          next: null,
        })
      }
    })

    test(`D8 matrix [${topology} × ${catalogMode}]: session/projections RPC across asOfSeq = -1, 0, 5`, async (t) => {
      for (const seq of [-1, 0, 5]) {
        const env = setupEnvironment(t, topology, catalogMode)
        if (catalogMode === 'resolved') await flushAsync()
        for (const srv of env.servers) {
          srv.relay.invokeHandlers['session/projections'] = () => ({
            kind: 'sequenced',
            asOfSeq: seq,
            values: { modelSelection: RAW_UNSELECTED, title: `seq-${seq}` },
          })
          const p = env.gateway.rpcBridge(
            'session/projections',
            { args: { request: { sessionId: toVirtual(srv.serverId, `sess-${seq}`) } } },
            undefined,
            env.gateway.operatorPeer(),
          )
          if (catalogMode === 'cold-start-pending') {
            await flushAsync()
            srv.relay.releaseCatalog()
          }
          const res = await p
          assert.equal(res.ok, true)
          assertNoRawUnselectedAnywhere(res.value, `session/projections [${topology} × ${catalogMode} × seq=${seq}]`)
          if (catalogMode === 'missing') {
            assert.equal(Object.prototype.hasOwnProperty.call(res.value.values, 'modelSelection'), false)
          } else {
            assert.deepEqual(res.value.values.modelSelection, { lastUsed: null, next: srv.expectedDefault })
          }
        }
      }
    })

    test(`D8 matrix [${topology} × ${catalogMode}]: session/follow live stream across asOfSeq = -1, 0, 5`, async (t) => {
      for (const seq of [-1, 0, 5]) {
        const env = setupEnvironment(t, topology, catalogMode)
        if (catalogMode === 'resolved') await flushAsync()
        for (const srv of env.servers) {
          srv.relay.streamHandlers['session/follow'] = () => (async function* () {
            yield {
              type: 'snapshot',
              header: { version: 4, id: `live-${seq}`, cwd: '/tmp' },
              cursor: seq >= 0 ? seq : 0,
              records: [],
              projections: { kind: 'sequenced', asOfSeq: seq, values: { modelSelection: RAW_UNSELECTED, title: `live-${seq}` } },
            }
          })()
          const stream = await env.gateway.wireTap(
            'session/follow',
            { args: { request: { address: { kind: 'session', sessionId: toVirtual(srv.serverId, `live-${seq}`) } } } },
            undefined,
            env.gateway.operatorPeer(),
            undefined,
            { signal: undefined },
          )
          const iter = stream[Symbol.asyncIterator]()
          const nextPromise = iter.next()
          if (catalogMode === 'cold-start-pending') {
            await flushAsync()
            srv.relay.releaseCatalog()
          }
          const first = await nextPromise
          assert.equal(first.done, false)
          assertNoRawUnselectedAnywhere(first.value, `session/follow live [${topology} × ${catalogMode} × seq=${seq}]`)
          if (catalogMode === 'missing') {
            assert.equal(Object.prototype.hasOwnProperty.call(first.value.projections.values, 'modelSelection'), false)
          } else {
            assert.deepEqual(first.value.projections.values.modelSelection, { lastUsed: null, next: srv.expectedDefault })
          }
          await iter.return?.(undefined)
        }
      }
    })

    test(`D8 matrix [${topology} × ${catalogMode}]: session/follow cached SWR snapshot across asOfSeq = -1, 0, 5`, async (t) => {
      for (const seq of [-1, 0, 5]) {
        const env = setupEnvironment(t, topology, catalogMode, { historyCache: true })
        if (catalogMode === 'resolved') await flushAsync()
        for (const srv of env.servers) {
          const rawId = `cached-${seq}`
          const snapshot = {
            type: 'snapshot',
            header: { version: 4, id: rawId, cwd: '/tmp' },
            cursor: seq >= 0 ? seq : 0,
            records: [],
            hasMore: false,
            projections: { kind: 'sequenced', asOfSeq: seq, values: { modelSelection: RAW_UNSELECTED, title: rawId } },
          }
          env.historyCache.putSnapshot(srv.serverId, { kind: 'session', sessionId: rawId }, snapshot, 'visited')
          const controller = new AbortController()
          srv.relay.streamHandlers['session/follow'] = (_args, sig) => {
            const gate = createGate(sig)
            gate.push({
              type: 'snapshot-sync',
              mode: 'unchanged',
              cursor: snapshot.cursor,
              hasMore: false,
              projections: snapshot.projections,
            })
            return gate.iterable
          }
          const stream = await env.gateway.wireTap(
            'session/follow',
            { args: { request: { address: { kind: 'session', sessionId: toVirtual(srv.serverId, rawId) } } } },
            undefined,
            env.gateway.operatorPeer(),
            controller.signal,
            { signal: controller.signal },
          )
          const iter = stream[Symbol.asyncIterator]()
          const firstPromise = iter.next()
          if (catalogMode === 'cold-start-pending') {
            await flushAsync()
            srv.relay.releaseCatalog()
          }
          const first = await firstPromise
          assert.equal(first.done, false)
          assertNoRawUnselectedAnywhere(first.value, `session/follow cached [${topology} × ${catalogMode} × seq=${seq}]`)
          if (catalogMode === 'missing') {
            assert.equal(Object.prototype.hasOwnProperty.call(first.value.projections.values, 'modelSelection'), false)
          } else {
            assert.deepEqual(first.value.projections.values.modelSelection, { lastUsed: null, next: srv.expectedDefault })
          }
          controller.abort()
          await iter.return?.(undefined)
        }
      }
    })

    test(`D8 matrix [${topology} × ${catalogMode}]: session/control baseline & delta across seq = 0, 5`, async (t) => {
      const env = setupEnvironment(t, topology, catalogMode, { mergeGateway: true })
      if (catalogMode === 'resolved') await flushAsync()

      const controller = new AbortController()
      t.after(() => controller.abort())
      const merged = await env.gateway.wireTap(
        'session/control',
        { args: {} },
        undefined,
        env.gateway.operatorPeer(),
        controller.signal,
        { signal: controller.signal },
      )
      const iter = merged[Symbol.asyncIterator]()
      env.localGate.push({ type: 'baseline', value: { projections: {} } })
      const [localBase] = await readSome(iter, 1)
      assert.equal(localBase.type, 'baseline')

      for (const srv of env.servers) {
        await waitForStream(srv.relay, 1)
        const gate = srv.relay.streams[0].gate
        gate.push({
          type: 'baseline',
          value: {
            projections: {
              'ctrl-0': { asOfSeq: 0, values: { modelSelection: RAW_UNSELECTED, title: 'base-0' } },
              'ctrl-5': { asOfSeq: 5, values: { modelSelection: RAW_UNSELECTED, title: 'base-5' } },
            },
          },
        })
        gate.push({
          type: 'projection',
          sessionId: 'ctrl-delta',
          seq: 5,
          changes: [{ key: 'modelSelection', val: RAW_UNSELECTED }, { key: 'title', val: 'delta-5' }],
        })
        const expectedCount = catalogMode === 'missing' ? 3 : 6
        const readPromise = readSome(iter, expectedCount)
        if (catalogMode === 'cold-start-pending') {
          await flushAsync()
          srv.relay.releaseCatalog()
        }
        const frames = await readPromise
        assertNoRawUnselectedAnywhere(frames, `session/control [${topology} × ${catalogMode} × ${srv.serverId}]`)
        const modelFrames = frames.filter((f) => f.key === 'modelSelection')
        if (catalogMode === 'missing') {
          assert.equal(modelFrames.length, 0, 'session/control must omit unselected modelSelection when catalog default is missing')
        } else {
          assert.equal(modelFrames.length, 3, 'session/control must rewrite baseline(0), baseline(5), and delta(5)')
          for (const frame of modelFrames) {
            assert.deepEqual(frame.value, { lastUsed: null, next: srv.expectedDefault })
          }
        }
      }

      controller.abort()
      await iter.return?.(undefined)
    })
  }
}
