'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { PreviewCache } = require('../lib/preview-cache.js')
const {
  RelayError,
  createRequestAbortScope,
  classifyTransportError,
  createRelayTransport,
  invokeTimeoutMs,
  uploadBudgetMs,
  uploadInit,
  PEER_UPLOAD_RECOVERY_MARGIN_MS,
} = require('../lib/relay-client/transport.js')

function makeDeps(overrides = {}) {
  let state = overrides.state ?? 'online'
  let stopped = overrides.stopped ?? false
  let credentialsDigest = overrides.credentialsDigest ?? 'digest-1'
  let connectionGeneration = overrides.connectionGeneration ?? 1
  let snapshotUnsupported = false
  const failures = []
  const states = []
  let clearedErrors = 0
  const deps = {
    fetchImpl: overrides.fetchImpl ?? (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })),
    requestTimeoutMs: overrides.requestTimeoutMs ?? 100,
    peerRecoveryMarginMs: overrides.peerRecoveryMarginMs ?? 0,
    previewCache: overrides.previewCache ?? new PreviewCache(),
    currentCredentials: overrides.currentCredentials ?? (() => ({ url: 'https://relay.example.com', token: 'tok' })),
    requireCredentials: overrides.requireCredentials ?? (() => ({ url: 'https://relay.example.com', token: 'tok' })),
    getState: () => state,
    isStopped: () => stopped,
    getCredentialsDigest: () => credentialsDigest,
    getConnectionGeneration: () => connectionGeneration,
    setState: (next) => {
      state = next
      states.push(next)
    },
    noteFailure: (code) => {
      failures.push(code)
    },
    clearLastError: () => {
      clearedErrors += 1
    },
    isSnapshotUnsupported: () => snapshotUnsupported,
    setSnapshotUnsupported: (value) => {
      snapshotUnsupported = value
    },
  }
  return {
    deps,
    failures,
    states,
    get state() { return state },
    setStateValue(v) { state = v },
    setStopped(v) { stopped = v },
    setGeneration(v) { connectionGeneration = v },
    get clearedErrors() { return clearedErrors },
  }
}

test('createRequestAbortScope: links external abort, arms timeout, and cleans up listeners and unfired timers', async () => {
  const external = new AbortController()
  const scope = createRequestAbortScope(external.signal)
  assert.equal(scope.signal.aborted, false)
  assert.equal(scope.externalAborted(), false)
  external.abort()
  assert.equal(scope.signal.aborted, true)
  assert.equal(scope.externalAborted(), true)
  scope.cleanup()

  // Cleanup before external abort must detach the listener so later external aborts do not fire.
  const detachedExternal = new AbortController()
  const detachedScope = createRequestAbortScope(detachedExternal.signal)
  detachedScope.cleanup()
  detachedExternal.abort()
  assert.equal(detachedScope.signal.aborted, false)

  const detachedOnceExternal = new AbortController()
  const detachedOnceScope = createRequestAbortScope(detachedOnceExternal.signal, { once: true })
  detachedOnceScope.cleanup()
  detachedOnceExternal.abort()
  assert.equal(detachedOnceScope.signal.aborted, false)

  const timedScope = createRequestAbortScope()
  timedScope.armTimeout(15)
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(timedScope.timedOut, true)
  assert.equal(timedScope.activeTimeoutMs, 15)
  assert.equal(timedScope.signal.aborted, true)
  timedScope.cleanup()

  // Cleanup before timers fire must cancel both idle and hard timeouts.
  const cancelledTimerScope = createRequestAbortScope()
  cancelledTimerScope.armTimeout(15)
  cancelledTimerScope.armHardTimeout(20)
  cancelledTimerScope.cleanup()
  await new Promise((resolve) => setTimeout(resolve, 45))
  assert.equal(cancelledTimerScope.timedOut, false)
  assert.equal(cancelledTimerScope.signal.aborted, false)
})

test('classifyTransportError: maps aborted, request-timeout, timeout, offline, and preserves RelayError', () => {
  const aborted = classifyTransportError(new Error('boom'), {
    externalAborted: true,
    timedOut: true,
    timeoutMs: 50,
  })
  assert.equal(aborted.code, 'aborted')

  const failures = []
  let offlineCount = 0
  const reqTimeout = classifyTransportError(new Error('abort'), {
    externalAborted: false,
    timedOut: true,
    timeoutMs: 120,
    timeoutSetsOffline: false,
    onFailure: (code) => failures.push(code),
    onOffline: () => { offlineCount += 1 },
  })
  assert.equal(reqTimeout.code, 'request-timeout')
  assert.match(reqTimeout.message, /120 ms/)
  assert.deepEqual(failures, ['request-timeout'])
  assert.equal(offlineCount, 0)

  const jsonTimeout = classifyTransportError(new Error('abort'), {
    externalAborted: false,
    timedOut: true,
    timeoutMs: 200,
    timeoutCode: 'timeout',
    onFailure: (code) => failures.push(code),
    onOffline: () => { offlineCount += 1 },
  })
  assert.equal(jsonTimeout.code, 'timeout')
  assert.equal(offlineCount, 0)

  const existing = new RelayError('bad-response', 'corrupt payload', 200)
  assert.equal(
    classifyTransportError(existing, {
      externalAborted: false,
      timedOut: false,
      timeoutMs: 100,
      preserveRelayError: true,
    }),
    existing,
  )

  const netErr = classifyTransportError(new Error('ECONNRESET'), {
    externalAborted: false,
    timedOut: false,
    timeoutMs: 100,
    onFailure: (code) => failures.push(code),
    onOffline: () => { offlineCount += 1 },
  })
  assert.equal(netErr.code, 'offline')
  assert.equal(offlineCount, 1)
})

test('invokeTimeoutMs, uploadBudgetMs, and uploadInit apply peerRecoveryMarginMs and streaming headers', () => {
  assert.equal(invokeTimeoutMs(15_000, '{}', PEER_UPLOAD_RECOVERY_MARGIN_MS), 35_000)
  assert.equal(uploadBudgetMs(15_000, 2 * 1024 * 1024, PEER_UPLOAD_RECOVERY_MARGIN_MS), 55_000)
  assert.equal(uploadBudgetMs(15_000, undefined, PEER_UPLOAD_RECOVERY_MARGIN_MS), 900_000)

  const body = new ReadableStream({ start(c) { c.close() } })
  const init = uploadInit('secret-tok', body)
  assert.equal(init.method, 'POST')
  assert.equal(init.redirect, 'manual')
  assert.equal(init.headers.authorization, 'Bearer secret-tok')
  assert.equal(init.headers['content-type'], 'application/octet-stream')
  assert.equal(init.duplex, 'half')
})

test('transport.failureOf: maps auth walls, refusal codes, 502/503/504 offline, and generic statuses', () => {
  const ctx = makeDeps()
  const transport = createRelayTransport(ctx.deps)

  const revoked = transport.failureOf(401, { reason: 'unpaired' })
  assert.equal(revoked.code, 'revoked')
  assert.equal(ctx.state, 'revoked')

  const unauth = transport.failureOf(401, { error: { code: 'relay-unauthorized', message: 'bad secret' } })
  assert.equal(unauth.code, 'relay-unauthorized')
  assert.equal(ctx.state, 'revoked')

  const incompatible = transport.failureOf(403, { reason: 'relay-only' })
  assert.equal(incompatible.code, 'incompatible')
  assert.equal(ctx.state, 'incompatible')

  const notShared = transport.failureOf(403, { error: { code: 'not-shared', message: 'nope' } })
  assert.equal(notShared.code, 'not-shared')

  const badGw = transport.failureOf(502, undefined)
  assert.equal(badGw.code, 'offline')
  assert.equal(ctx.state, 'offline')

  const other = transport.failureOf(418, undefined)
  assert.equal(other.code, 'http-418')
})

test('transport.exchangeRequest and postRelayJson: timeout classification and stale connectionGeneration guard', async () => {
  const neverFetch = (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
  })

  const ctx1 = makeDeps({ fetchImpl: neverFetch, requestTimeoutMs: 25 })
  const t1 = createRelayTransport(ctx1.deps)
  const keepAlive = setTimeout(() => {}, 500)
  try {
    await assert.rejects(
      () => t1.exchangeRequest('https://relay.example.com/test', { method: 'POST' }, undefined, true, {
        timeoutMs: 25,
        timeoutSetsOffline: false,
      }),
      (err) => err instanceof RelayError && err.code === 'request-timeout',
    )
  } finally {
    clearTimeout(keepAlive)
  }
  assert.equal(ctx1.state, 'online')
  assert.deepEqual(ctx1.failures, ['request-timeout'])

  // postRelayJson should not mutate state or lastError if connectionGeneration moved mid-flight.
  let releaseReject
  const ctx2 = makeDeps({
    requestTimeoutMs: 200,
    fetchImpl: () => new Promise((_resolve, reject) => { releaseReject = reject }),
  })
  const t2 = createRelayTransport(ctx2.deps)
  const pending = t2.postRelayJson('/_dsh/zen-remote/relay/v1/fs/list', { path: '/' })
  ctx2.setGeneration(2)
  releaseReject(new Error('socket closed'))
  await assert.rejects(() => pending, (err) => err instanceof RelayError && err.code === 'offline')
  assert.equal(ctx2.state, 'online')
  assert.deepEqual(ctx2.failures, [])
})

test('transport.fetchSessionSnapshot: caches 404 unsupported downgrade without flipping offline', async () => {
  let calls = 0
  const ctx = makeDeps({
    fetchImpl: async () => {
      calls += 1
      return new Response(JSON.stringify({ ok: false }), { status: 404 })
    },
  })
  const transport = createRelayTransport(ctx.deps)
  const first = await transport.fetchSessionSnapshot({ address: { id: 's1' } })
  const second = await transport.fetchSessionSnapshot({ address: { id: 's1' } })
  assert.deepEqual(first, { ok: false, reason: 'unsupported' })
  assert.deepEqual(second, { ok: false, reason: 'unsupported' })
  assert.equal(calls, 1)
  assert.equal(ctx.state, 'online')
})

test('transport.invoke: preserves validated remainingSessionIds on workspace/session-delete-failed and drops invalid or unrelated arrays', async () => {
  const mkTransport = (body) => {
    const ctx = makeDeps({
      fetchImpl: async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }),
    })
    return createRelayTransport(ctx.deps)
  }

  const tValid = mkTransport({
    ok: false,
    error: {
      code: 'workspace/session-delete-failed',
      message: 'partial delete failure',
      details: { sessionId: 's-main', remainingSessionIds: ['s-child', 's-sidechat'] },
    },
  })
  await assert.rejects(
    () => tValid.invoke('workspace', 'deleteSession', { request: { sessionId: 's-main' } }),
    (err) => {
      assert.equal(err instanceof RelayError, true)
      assert.equal(err.code, 'workspace/session-delete-failed')
      assert.deepEqual(err.details, { sessionId: 's-main', remainingSessionIds: ['s-child', 's-sidechat'] })
      return true
    },
  )

  const tInvalidArray = mkTransport({
    ok: false,
    error: {
      code: 'workspace/session-delete-failed',
      message: 'bad array',
      details: { sessionId: 's-main', remainingSessionIds: ['s-child', 42] },
    },
  })
  await assert.rejects(
    () => tInvalidArray.invoke('workspace', 'deleteSession', { request: { sessionId: 's-main' } }),
    (err) => {
      assert.equal(err instanceof RelayError, true)
      assert.deepEqual(err.details, { sessionId: 's-main' })
      return true
    },
  )

  const tUnrelatedCode = mkTransport({
    ok: false,
    error: {
      code: 'workspace/other-error',
      message: 'unrelated',
      details: { sessionId: 's-main', remainingSessionIds: ['s-child'] },
    },
  })
  await assert.rejects(
    () => tUnrelatedCode.invoke('workspace', 'deleteSession', { request: { sessionId: 's-main' } }),
    (err) => {
      assert.equal(err instanceof RelayError, true)
      assert.deepEqual(err.details, { sessionId: 's-main' })
      return true
    },
  )
})
