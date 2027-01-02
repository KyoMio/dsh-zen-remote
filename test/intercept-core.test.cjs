'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { request } = require('./util.cjs')
const { waitFor } = require('./helpers/wait.cjs')
const { closeServerGracefully } = require('./helpers/cleanup.cjs')
const routes = require('../lib/client-routes.js')
const { checkGatewayShape } = require('../lib/intercept-shape.js')
const { installIntercept, behaviorSelfCheck, runSelfCheck, CLIENT_METHOD_FIELDS, OPTIONAL_CLIENT_METHOD_FIELDS, REMOTE_READ_METHODS, REMOTE_UPLINK_STREAM_METHODS, SESSION_STREAM_HOLD_ENDPOINTS, isRemoteWrite, rewriteFrame, rewriteRemoteEventFrame } = require('../lib/intercept.js')
const { toVirtual } = require('../lib/virtual-id.js')
const { createSessionHistoryCache } = require('../lib/session-history-cache.js')
const { encodeSessionReferenceUri, decodeSessionReferenceUri } = require('../lib/relay-server.js')
const { RelayError } = require('../lib/relay-client.js')
const { symbols } = require('@deepseek-ai/cordis')
const {
  SERVER_ID,
  LOCAL_ID,
  VIRTUAL_ID,
  SERVER_MARK,
  MARK,
  P,
  FakeTypertGateway,
  createFakeRelay,
  makeLog,
  clockWithFakeNow,
  install,
  drained,
  createGate,
  createFakeUplink,
  createControllableRelay,
  createMergeGateway,
  readSome,
  waitForStream,
  flushAsync,
  LOCAL_WS,
  LOCAL_BASELINE,
  remoteWorkspace,
  REMOTE_BASELINE,
  createUiModel,
  EVT,
  READY,
  LOCAL_WATERFALL,
  SERVER_WATERFALL,
  V_REMOTE_EVENT,
  openMergedEvents,
  waitUntil,
} = require('./helpers/intercept-harness.cjs')

test('checkGatewayShape: the faithful fake passes with no reasons', () => {
  const verdict = checkGatewayShape(new FakeTypertGateway())
  assert.equal(verdict.ok, true)
  assert.deepEqual(verdict.notes, [])
})

test('intercept-harness exit cleanup removes only the created home and restores a replaced DSH_HOME untouched', () => {
  const harnessPath = path.join(__dirname, 'helpers', 'intercept-harness.cjs')
  const originalHome = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-harness-original-'))
  const replacementHome = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-harness-replacement-'))
  const tempFiles = []
  fs.writeFileSync(path.join(replacementHome, 'keep.txt'), 'keep')
  try {
    const script = [
      "const fs = require('node:fs')",
      `require(${JSON.stringify(harnessPath)})`,
      'fs.writeFileSync(process.env.REPORT_FILE + ".created", process.env.DSH_HOME)',
      'if (process.env.SCENARIO === "replaced") process.env.DSH_HOME = process.env.REPLACEMENT_HOME',
      'process.on("exit", () => {',
      '  fs.writeFileSync(process.env.REPORT_FILE, JSON.stringify({ dshHomeAfterCleanup: process.env.DSH_HOME }))',
      '})',
    ].join('\n')
    const run = (scenario) => {
      const reportPath = path.join(os.tmpdir(), `zr-harness-report-${process.pid}-${scenario}.json`)
      const createdPath = `${reportPath}.created`
      tempFiles.push(reportPath, createdPath)
      const result = spawnSync(process.execPath, ['-e', script], {
        cwd: path.join(__dirname, '..'),
        env: {
          ...process.env,
          DSH_HOME: originalHome,
          REPORT_FILE: reportPath,
          REPLACEMENT_HOME: replacementHome,
          SCENARIO: scenario,
        },
        encoding: 'utf8',
      })
      assert.equal(result.status, 0, result.stderr || result.stdout)
      const createdHome = fs.readFileSync(createdPath, 'utf8')
      assert.notEqual(createdHome, originalHome, 'the harness creates its own throwaway home')
      assert.equal(fs.existsSync(createdHome), false, 'the created home is removed at exit')
      const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'))
      return { createdHome, report }
    }

    const untouched = run('untouched')
    assert.equal(untouched.report.dshHomeAfterCleanup, originalHome, 'the previous DSH_HOME is restored')
    assert.equal(fs.existsSync(originalHome), true, 'the original home was never touched')

    const replaced = run('replaced')
    assert.equal(replaced.report.dshHomeAfterCleanup, replacementHome, 'a changed DSH_HOME is left as the caller set it')
    assert.equal(fs.existsSync(replacementHome), true, 'the replacement directory survives the exit cleanup')
    assert.equal(fs.existsSync(path.join(replacementHome, 'keep.txt')), true, 'files inside the replacement directory survive')
  } finally {
    fs.rmSync(originalHome, { recursive: true, force: true })
    fs.rmSync(replacementHome, { recursive: true, force: true })
    for (const file of tempFiles) fs.rmSync(file, { force: true })
  }
})

test('checkGatewayShape: each broken shape fails with its own reason', () => {
  // a) missing method — a STANDALONE class: a subclass cannot hide an
  //    inherited method by deletion, and its own constructor source would
  //    fail the dynamic-call check instead
  class MissingDispatch {
    constructor() {
      this.wireStream = { open: (endpoint, payload, uplink, peer, signal) => this.openWireStream(endpoint, payload, uplink, peer, signal, { signal }) }
      this.rpcBridge = (endpoint, payload, signal, peer) => this.dispatchRpc(endpoint, payload, signal, peer)
      this.wireTap = (endpoint, payload, uplink, peer, signal, control) => this.openWireStream(endpoint, payload, uplink, peer, control.signal, control)
    }
    operatorPeer() { return { id: 'p' } }
    openWireStream(endpoint, payload, uplink, peer, signal, control) {
      return (async function* () { yield { type: 'baseline' } })()
    }
  }
  const missing = checkGatewayShape(new MissingDispatch())
  assert.equal(missing.ok, false)
  assert.deepEqual(missing.reasons, ['prototype: dispatchRpc is not a function'])

  class WrongArity extends FakeTypertGateway {}
  WrongArity.prototype.dispatchRpc = function (endpoint, payload, signal) { return this.dispatchRpc(endpoint, payload, signal) }
  const arity = checkGatewayShape(new WrongArity())
  assert.equal(arity.ok, false)
  assert.ok(arity.reasons.some((r) => r.includes('dispatchRpc has 3 parameters, expected 4')), arity.reasons.join('; '))

  // c) constructor binds directly instead of dynamic lookup — the load-bearing
  //    check: everything else looks fine, only the source grep refuses.
  class ClosureGateway {
    constructor() {
      const proto = ClosureGateway.prototype
      this.rpcBridge = (endpoint, payload, signal, peer) => proto.dispatchRpc.call(this, endpoint, payload, signal, peer)
      this.wireTap = (endpoint, payload, uplink, peer, signal, control) => proto.openWireStream.call(this, endpoint, payload, uplink, peer, control.signal, control)
    }
    operatorPeer() { return { id: 'p' } }
    dispatchRpc(endpoint, payload, signal, peer) { this.rpcCalls = this.rpcCalls || []; return Promise.resolve({ ok: true, value: null }) }
    openWireStream(endpoint, payload, uplink, peer, signal, control) { return (async function* () { yield { type: 'baseline' } })() }
  }
  Object.defineProperty(ClosureGateway.prototype, 'wireStream', { value: { open() { return (async function* () { yield { type: 'baseline' } })() } }, enumerable: true })
  const closure = checkGatewayShape(new ClosureGateway())
  assert.equal(closure.ok, false)
  assert.equal(closure.reasons.length, 2, closure.reasons.join('; '))
  assert.ok(closure.reasons.every((r) => r.startsWith('constructor:')), closure.reasons.join('; '))

  for (const junk of [undefined, null, 42, 'gateway', []]) {
    const verdict = checkGatewayShape(junk)
    assert.equal(verdict.ok, false, String(typeof junk))
    assert.ok(verdict.reasons.length > 0)
  }
})

test('checkGatewayShape: an existing own property is a note, not a failure', () => {
  const raw = new FakeTypertGateway()
  raw.dispatchRpc = function (endpoint, payload, signal, peer) { return FakeTypertGateway.prototype.dispatchRpc.call(this, endpoint, payload, signal, peer) }
  const verdict = checkGatewayShape(raw)
  assert.equal(verdict.ok, true)
  assert.equal(verdict.notes.length, 1)
  assert.match(verdict.notes[0], /dispatchRpc.*own property/)
})

/** The DSH 0.2.1-alpha.3 gateway shape: openWireStream takes a seventh
 * `uplinkWindow`, the mux call site passes `window`, operatorPeer is gone
 * and every stream asserts a live Peer (RT dsh-api-gateway 0.2.1-alpha.3). */
class Alpha3TypertGateway {
  constructor() {
    this.streamCalls = []
    this.wireStream = {
      open: (endpoint, payload, uplink, peer, signal) => this.openWireStream(endpoint, payload, uplink, peer, signal, new AbortController()),
    }
    this.rpcBridge = (endpoint, payload, signal, peer) => this.dispatchRpc(endpoint, payload, signal, peer)
    this.muxTap = (endpoint, payload, uplink, peer, control, window) => this.openWireStream(endpoint, payload, uplink, peer, control.signal, control, window)
  }
  async dispatchRpc(endpoint, payload, signal, peer) {
    if (peer === undefined) throw new TypeError("Cannot read properties of undefined (reading 'signal')")
    return { ok: true, value: { endpoint } }
  }
  async openWireStream(endpoint, payload, uplink, peer, signal, control, uplinkWindow) {
    if (peer === undefined) throw new TypeError("Cannot read properties of undefined (reading 'signal')")
    this.streamCalls.push({ endpoint, payload, uplink, peer, signal, control, uplinkWindow })
    return (async function* () { yield { type: 'baseline', value: { items: [] } } })()
  }
}

test('checkGatewayShape: the alpha.3 7-parameter openWireStream and window call site pass', () => {
  assert.equal(Alpha3TypertGateway.prototype.openWireStream.length, 7)
  const verdict = checkGatewayShape(new Alpha3TypertGateway())
  assert.equal(verdict.ok, true, verdict.ok ? '' : verdict.reasons.join('; '))
})

test('checkGatewayShape: an 8-parameter openWireStream is still refused', () => {
  class TooMany extends Alpha3TypertGateway {}
  TooMany.prototype.openWireStream = function (a, b, c, d, e, f, g, h) { return Alpha3TypertGateway.prototype.openWireStream.call(this, a, b, c, d, e, f, g) }
  const verdict = checkGatewayShape(new TooMany())
  assert.equal(verdict.ok, false)
  assert.ok(verdict.reasons.some((r) => r.includes('has 8 parameters, expected 6 or 7')), verdict.reasons.join('; '))
})

test('alpha.3: the wrap passes uplinkWindow through and the self-check opens as the owner Peer', async () => {
  const gateway = new Alpha3TypertGateway()
  const relay = createFakeRelay()
  const { handle } = install(gateway, relay)
  const window = { credit: 4 }
  const control = new AbortController()
  const ownerPeer = { principal: { kind: 'owner' }, interactions: 'answer', signal: new AbortController().signal }
  const stream = await gateway.muxTap('job/list', { args: { request: { sessionId: 's1' } } }, undefined, ownerPeer, control, window)
  for await (const _ of stream) break
  assert.equal(gateway.streamCalls.at(-1).uplinkWindow, window, 'the 7th argument reached the original')
  assert.equal(gateway.streamCalls.at(-1).peer, ownerPeer)

  const noPeer = await behaviorSelfCheck(gateway, { timeoutMs: 500 })
  assert.equal(noPeer.ok, false, 'alpha.3 refuses a Peer-less probe (no operatorPeer fallback)')
  const outcome = await behaviorSelfCheck(gateway, { getPeer: () => ownerPeer })
  assert.deepEqual(outcome, { ok: true })
  assert.equal(gateway.streamCalls.at(-1).peer, ownerPeer)
  handle.uninstall()
})

test('a shape refusal installs nothing (wiring)', async () => {
  const { apply } = await import(INDEX_URL)
  class BrokenGateway extends FakeTypertGateway {}
  delete BrokenGateway.prototype.dispatchRpc
  const gateway = new BrokenGateway()
  const { ctx, registered, warns } = makeWiringCtx({ connection: { admit: () => ({}) }, typertGateway: { [symbols.original]: gateway } })
  apply(ctx, { role: 'client' })
  assert.equal(Object.prototype.hasOwnProperty.call(gateway, 'openWireStream'), false, 'no wrap on a broken gateway')
  assert.equal(Object.prototype.hasOwnProperty.call(gateway, 'dispatchRpc'), false)
  assert.ok(warns.some((args) => String(args[0]).includes('intercept not installed')), warns.map(String).join('|'))
  const status = await serveOnce(registered, '/_dsh/zen-remote/client/status')
  assert.equal(status.intercept.installed, false)
  assert.equal(status.intercept.shape.ok, false)
  assert.ok(status.intercept.shape.reasons.length > 0)
})

test('issue #53: the intercept waits for the connection service — absent means no install, present means install + self-check pass', async () => {
  const { apply } = await import(INDEX_URL)
  const gateway = new Alpha3TypertGateway()
  const ownerPeer = { principal: { kind: 'owner' }, interactions: 'answer', signal: new AbortController().signal }

  // typertGateway up, connection NOT yet: the install inject must not fire.
  // Before the fix the callback ran on typertGateway alone, the self-check
  // could not mint an owner Peer (the host gateway service only pulls
  // connection in through a NESTED inject, so it lags), the alpha.3 gateway
  // answered `reading 'signal'` and the one-retry-then-uninstall policy tore
  // the whole interception down with no recovery path.
  const early = makeWiringCtx({ typertGateway: { [symbols.original]: gateway } })
  apply(early.ctx, { role: 'client' })
  assert.equal(Object.prototype.hasOwnProperty.call(gateway, 'openWireStream'), false,
    'no wrap while the connection service is absent')
  assert.equal(Object.prototype.hasOwnProperty.call(gateway, 'dispatchRpc'), false)
  assert.ok(!early.warns.some((args) => String(args[0]).includes('client intercept')),
    'the typert intercept wiring stayed silent while connection was absent (the plugin-route intercept refusal above is its own, unrelated install)')

  // connection arrives — a fresh apply is the unit-level stand-in for the
  // service registering after the gateway: the inject now fires, the wrap
  // installs, and the self-check opens workspace/follow AS the minted owner
  // Peer instead of undefined.
  const wired = makeWiringCtx({
    connection: { createPeer: () => ownerPeer },
    typertGateway: { [symbols.original]: gateway },
  })
  apply(wired.ctx, { role: 'client' })
  assert.equal(Object.prototype.hasOwnProperty.call(gateway, 'openWireStream'), true,
    'the wrap installed once connection is available')
  const deadline = Date.now() + 2_000
  while (!wired.infos.some((args) => String(args[0]).includes('self-check passed'))) {
    if (Date.now() > deadline) {
      assert.fail('the self-check never passed — infos=' + JSON.stringify(wired.infos.map(String))
        + ' warns=' + JSON.stringify(wired.warns.map(String)))
    }
    await flushAsync()
  }
  assert.equal(gateway.streamCalls.at(-1).peer, ownerPeer,
    'the probe reached the gateway as the minted owner Peer, never undefined')
})

test('a call without virtual ids reaches the original method untouched', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  const { handle } = install(gateway, relay)
  const payload = { args: { request: { sessionId: LOCAL_ID, title: '本地改名' } } }
  const envelope = await gateway.rpcBridge('session/rename', payload, undefined, gateway.operatorPeer())
  assert.deepEqual(relay.invokes, [], 'nothing travels to the relay')
  assert.equal(gateway.rpcCalls.length, 1)
  assert.equal(gateway.rpcCalls[0].payload, payload, 'the original payload object, not a copy')
  assert.deepEqual(envelope, { ok: true, value: { endpoint: 'session/rename' } })
  assert.equal(handle.wrappedCalls().dispatchRpc, 1, 'the wrap was entered')
  handle.uninstall()
})

test('a non-global stream without virtual ids passes through verbatim, uplink included', async () => {
  const frames = [{ type: 'rows', jobs: [] }, { type: 'order', workspaceIds: [] }]
  const gateway = new FakeTypertGateway({ stream: { 'job/list': frames } })
  const relay = createFakeRelay()
  const { handle } = install(gateway, relay)
  const uplink = { write() {} }
  const control = { signal: undefined }
  const iterable = await gateway.wireTap('job/list', { args: {} }, uplink, gateway.operatorPeer(), undefined, control)
  assert.deepEqual(await drained(iterable), frames, 'frames unchanged')
  assert.equal(relay.streams.length, 0)
  assert.equal(gateway.streamCalls.length, 1)
  assert.equal(gateway.streamCalls[0].uplink, uplink, 'the uplink object rides through')
  assert.equal(gateway.streamCalls[0].control, control)
  assert.equal(handle.wrappedCalls().openWireStream, 1)
  handle.uninstall()
})

test('session/page forwards the ORIGINAL id and passes the result through', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  const pageValue = { records: [{ type: 'event', event: { type: 'user/message', seq: 1, data: {} } }], hasMore: false }
  relay.invokeValue = pageValue
  const { handle } = install(gateway, relay)
  const args = { request: { address: { kind: 'session', sessionId: VIRTUAL_ID }, throughSeq: 5 } }
  const envelope = await gateway.rpcBridge('session/page', { args }, undefined, gateway.operatorPeer())
  assert.equal(envelope.ok, true)
  assert.equal(envelope.value, pageValue, 'session/page has no result ids — the value is untouched')
  assert.deepEqual(relay.invokes, [{
    namespace: 'session',
    method: 'page',
    args: { request: { address: { kind: 'session', sessionId: LOCAL_ID }, throughSeq: 5 } },
    signal: undefined,
  }])
  assert.equal(args.request.address.sessionId, VIRTUAL_ID, 'the caller arguments are never mutated')
  handle.uninstall()
})

test('a subagent address restores childSessionId and optional parentSessionId, rejecting cross-server pairs', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  const { handle } = install(gateway, relay)
  const childId = 'session-child-original'
  const envelope = await gateway.rpcBridge('session/page', {
    args: { request: { address: { kind: 'subagent', parentSessionId: toVirtual(SERVER_ID, 'session-parent'), childSessionId: childId, mode: 'continuable' } } },
  }, undefined, undefined)
  assert.equal(envelope.ok, true)
  assert.equal(relay.invokes[0].args.request.address.parentSessionId, 'session-parent')
  assert.equal(relay.invokes[0].args.request.address.childSessionId, childId, 'non-virtual child id stays untouched')

  const bothVirtual = await gateway.rpcBridge('session/page', {
    args: { request: { address: { kind: 'subagent', parentSessionId: toVirtual(SERVER_ID, 'p2'), childSessionId: toVirtual(SERVER_ID, 'c2'), mode: 'continuable' } } },
  }, undefined, undefined)
  assert.equal(bothVirtual.ok, true)
  assert.equal(relay.invokes[1].args.request.address.parentSessionId, 'p2')
  assert.equal(relay.invokes[1].args.request.address.childSessionId, 'c2')

  const childOnly = await gateway.rpcBridge('session/page', {
    args: { request: { address: { kind: 'subagent', childSessionId: toVirtual(SERVER_ID, 'c3') } } },
  }, undefined, undefined)
  assert.equal(childOnly.ok, true)
  assert.equal(relay.invokes[2].args.request.address.childSessionId, 'c3')

  const cross = await gateway.rpcBridge('session/page', {
    args: { request: { address: { kind: 'subagent', parentSessionId: toVirtual(SERVER_ID, 'p'), childSessionId: toVirtual('eeeeeeee', 'c') } } },
  }, undefined, undefined)
  assert.equal(cross.ok, false)
  assert.equal(cross.error.code, 'remote-mismatch')
  handle.uninstall()
})

test('session/follow rewrites snapshot header ids to virtual and relays errors with codes', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  relay.streamFrames = [
    { type: 'snapshot', header: { version: 4, id: LOCAL_ID, cwd: '/tmp' }, cursor: 3, records: [] },
    { type: 'event', event: { type: 'session/end-seed', seq: 4, data: {} } },
  ]
  const { handle } = install(gateway, relay)
  const control = { signal: undefined }
  const iterable = gateway.wireTap('session/follow', { args: { request: { address: { kind: 'session', sessionId: VIRTUAL_ID }, assistantStream: true } } }, undefined, undefined, undefined, control)
  const frames = await drained(iterable)
  assert.equal(relay.streams.length, 1)
  assert.deepEqual(
    {
      namespace: relay.streams[0].namespace,
      method: relay.streams[0].method,
      args: relay.streams[0].args,
    },
    {
      namespace: 'session',
      method: 'follow',
      args: { request: { address: { kind: 'session', sessionId: LOCAL_ID }, assistantStream: true } },
    },
  )
  assert.ok(relay.streams[0].signal instanceof AbortSignal, 'session/follow passes a cancellable AbortSignal to upstream')
  assert.deepEqual(frames[0].header, { version: 4, id: VIRTUAL_ID, cwd: '/tmp' })
  assert.equal(frames[1], relay.streamFrames[1], 'event frames carry no session id — same object passes through')

  relay.streamFrames = []
  relay.streamThrow = new RelayError('unshared', 'the session is not shared any more')
  const refused = gateway.wireTap('session/follow', { args: { request: { address: { kind: 'session', sessionId: VIRTUAL_ID } } } }, undefined, undefined, undefined, control)
  await assert.rejects(drained(refused), (error) => {
    // The host folds unmarked errors into gateway/internal — only an error
    // marked isDSHRemoteError with a string code keeps its identity across
    // the wire (dsh-typert-protocol's remoteErrorOf).
    assert.equal(error.isDSHRemoteError, true, 'the marker remoteErrorOf checks')
    assert.equal(error.code, 'unshared')
    assert.equal(error.message, '远程已关闭', "the banner's word, never the server's internal message (T73)")
    assert.ok(error.details !== null && typeof error.details === 'object', 'details is an object')
    assert.equal(error instanceof RelayError, false, 'a locally built coded error, not the relay client class')
    return true
  })
  handle.uninstall()
})

test('job/list frames and workspace results get their session ids virtualized', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  const { handle } = install(gateway, relay)
  const owner = 'session-owner'
  relay.streamFrames = [{ type: 'rows', jobs: [{ id: 'j1', owner }, { id: 'j2', owner: LOCAL_ID }] }]
  const frames = await drained(gateway.wireTap('job/list', { args: { request: { sessionId: VIRTUAL_ID } } }, undefined, undefined, undefined, { signal: undefined }))
  assert.deepEqual(frames, [{ type: 'rows', jobs: [{ id: 'j1', owner: toVirtual(SERVER_ID, owner) }, { id: 'j2', owner: VIRTUAL_ID }] }])

  // job/follow: `opened{job}` and `status{job}` carry the job record — its
  // owner is a session id; the `output` frame has none and passes through.
  relay.streamFrames = [
    { type: 'opened', job: { id: 'j9', owner: LOCAL_ID, status: 'running' }, from: 0 },
    { type: 'output', chunks: [{ at: 1, text: 'hi', channel: 'stdout' }], next: 2, lossy: false },
    { type: 'status', job: { id: 'j9', owner: 'session-third', status: 'completed' } },
  ]
  const followFrames = await drained(gateway.wireTap('job/follow', { args: { request: { sessionId: VIRTUAL_ID, jobId: 'j9' } } }, undefined, undefined, undefined, { signal: undefined }))
  assert.deepEqual(followFrames, [
    { type: 'opened', job: { id: 'j9', owner: VIRTUAL_ID, status: 'running' }, from: 0 },
    { type: 'output', chunks: [{ at: 1, text: 'hi', channel: 'stdout' }], next: 2, lossy: false },
    { type: 'status', job: { id: 'j9', owner: toVirtual(SERVER_ID, 'session-third'), status: 'completed' } },
  ])

  const pinned = { pinnedSessionIds: [LOCAL_ID, 'session-other'] }
  relay.invokeValue = pinned
  const pin = await gateway.rpcBridge('workspace/pinSession', { args: { request: { sessionId: VIRTUAL_ID } } }, undefined, undefined)
  assert.deepEqual(pin.value, { pinnedSessionIds: [VIRTUAL_ID, toVirtual(SERVER_ID, 'session-other')] })
  assert.deepEqual(pinned, { pinnedSessionIds: [LOCAL_ID, 'session-other'] }, 'the relay value is copied, not mutated')

  relay.invokeValue = { ok: false, error: { code: 'session-not-found', sessionId: LOCAL_ID } }
  const feedback = await gateway.rpcBridge('messageFeedback/put', { args: { request: { sessionId: VIRTUAL_ID, messageId: 'm', rating: 'up' } } }, undefined, undefined)
  assert.equal(feedback.value.error.sessionId, VIRTUAL_ID, 'even the error variant carries its id rewritten')
  handle.uninstall()
})

test('an unregistered method carrying a virtual id is refused before anything runs', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  const { handle } = install(gateway, relay)
  const envelope = await gateway.rpcBridge('schedule/update', { args: { request: { id: 's1', sessionId: VIRTUAL_ID } } }, undefined, undefined)
  // `details: {}` is what the UI's server-response parser REQUIRES — a
  // details-less failure throws `invalid server-response failure` there.
  assert.deepEqual(envelope, { ok: false, error: { code: 'remote-unsupported', message: '此功能暂不支持远程会话', details: {} } })
  assert.equal(gateway.rpcCalls.length, 0, 'the local gateway never saw the virtual id')
  assert.equal(relay.invokes.length, 0)

  await assert.rejects(
    async () => gateway.wireTap('schedule/watch', { args: { agentId: VIRTUAL_ID, request: { objective: 'x', maxGoalRounds: 1 } } }, undefined, undefined, undefined, { signal: undefined }),
    (error) => error.isDSHRemoteError === true && error.code === 'remote-unsupported' && typeof error.details === 'object',
  )
  assert.equal(gateway.streamCalls.length, 0)
  assert.equal(relay.streams.length, 0)
  handle.uninstall()
})

test('a GLOBAL read owns no fields, so a stray id in its args stays local (T23b-2 merges)', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  const { handle } = install(gateway, relay)
  // session/list / workspace/follow / session/control own NO field — nothing
  // in their arguments locates a session, so nothing is forwarded and
  // nothing is refused: merging their state is T23b-2's job. (The deep scan
  // for unowned ids applies to UNREGISTERED methods, not to these.)
  const payload = { args: { _request: { cursor: VIRTUAL_ID } } }
  const envelope = await gateway.rpcBridge('session/list', payload, undefined, undefined)
  assert.deepEqual(envelope, { ok: true, value: { endpoint: 'session/list' } }, 'the local gateway answered')
  assert.equal(gateway.rpcCalls.length, 1)
  assert.equal(relay.invokes.length, 0)
  assert.equal(handle.diagnostics().recentFailures.length, 0)
  handle.uninstall()
})

// -- 6. server mismatch ------------------------------------------------------------

test('virtual ids from another server (or mixed servers) are remote-mismatch', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  const { handle } = install(gateway, relay)
  const foreign = toVirtual('ffffffff', 'session-elsewhere')

  const envelope = await gateway.rpcBridge('session/page', { args: { request: { address: { kind: 'session', sessionId: foreign } } } }, undefined, undefined)
  assert.equal(envelope.error.code, 'remote-mismatch')
  assert.equal(gateway.rpcCalls.length, 0)
  assert.equal(relay.invokes.length, 0)

  const mixed = await gateway.rpcBridge('schedule/update', { args: { request: { id: 's1', sessionId: VIRTUAL_ID, label: toVirtual('eeeeeeee', 'x') } } }, undefined, undefined)
  assert.equal(mixed.error.code, 'remote-mismatch')

  await assert.rejects(
    async () => gateway.wireTap('session/follow', { args: { request: { address: { kind: 'session', sessionId: foreign } } } }, undefined, undefined, undefined, { signal: undefined }),
    (error) => error.isDSHRemoteError === true && error.code === 'remote-mismatch',
  )
  handle.uninstall()
})

test('before the first handshake the answer is remote-offline, not mismatch', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  const { handle } = install(gateway, relay, { getServerId: () => undefined })
  const envelope = await gateway.rpcBridge('session/page', { args: { request: { address: { kind: 'session', sessionId: VIRTUAL_ID } } } }, undefined, undefined)
  // Not connected yet is a different fact from being pointed at the wrong
  // server — the settings surface words them differently.
  assert.deepEqual(envelope, { ok: false, error: { code: 'remote-offline', message: '尚未连接到服务端', details: {} } })
  handle.uninstall()

  const { handle: enHandle } = install(gateway, relay, { getServerId: () => undefined, lang: 'en' })
  const enEnvelope = await gateway.rpcBridge('session/page', { args: { request: { address: { kind: 'session', sessionId: VIRTUAL_ID } } } }, undefined, undefined)
  assert.deepEqual(enEnvelope, { ok: false, error: { code: 'remote-offline', message: 'Not connected to the server yet', details: {} } })
  enHandle.uninstall()
})

test('the mux\'s uplink inbox is released and the remote stream still opens', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  const { handle } = install(gateway, relay)
  relay.streamFrames = [{ type: 'snapshot', header: { id: LOCAL_ID } }]
  // The WebSocket multiplex channel passes an UplinkInbox on EVERY open —
  // never undefined — so the wrap must half-close it (the host's own move
  // for `$events`) and forward, not refuse: refusing uplinks would refuse
  // every remote stream the UI opens.
  let released = false
  const inbox = {
    [Symbol.asyncIterator]() { return this },
    next: async () => ({ done: true }),
    return() { released = true; return Promise.resolve({ done: true }) },
  }
  const frames = await drained(gateway.wireTap('session/follow', { args: { request: { address: { kind: 'session', sessionId: VIRTUAL_ID } } } }, inbox, undefined, undefined, { signal: undefined }))
  assert.equal(frames[0].header.id, VIRTUAL_ID, 'the stream opened and its frames were rewritten')
  assert.equal(relay.streams.length, 1, 'relay.openStream was called')
  assert.ok(released, 'the uplink inbox was return()-ed')
  assert.equal(gateway.streamCalls.length, 0, 'the local gateway stayed out of the path')
  // A hostile/broken uplink must not take the stream down with it.
  relay.streamFrames = [{ type: 'snapshot', header: { id: LOCAL_ID } }]
  const badUplink = { [Symbol.asyncIterator]() { throw new Error('no iterator for you') } }
  const frames2 = await drained(gateway.wireTap('session/follow', { args: { request: { address: { kind: 'session', sessionId: VIRTUAL_ID } } } }, badUplink, undefined, undefined, { signal: undefined }))
  assert.equal(frames2[0].header.id, VIRTUAL_ID, 'a non-iterable uplink is tolerated')
  handle.uninstall()
})

test('uninstall removes the own properties and restores the prototype path', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  const { handle } = install(gateway, relay)
  assert.equal(Object.prototype.hasOwnProperty.call(gateway, 'openWireStream'), true)
  handle.uninstall()
  handle.uninstall() // idempotent
  assert.equal(Object.prototype.hasOwnProperty.call(gateway, 'openWireStream'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(gateway, 'dispatchRpc'), false)
  const envelope = await gateway.rpcBridge('session/rename', { args: { request: { sessionId: 'S', title: 'x' } } }, undefined, undefined)
  assert.equal(gateway.rpcCalls.length, 1, 'calls reach the prototype method again')
  assert.equal(handle.wrappedCalls().dispatchRpc, 0, 'the wrap is out of the path — it never saw a call')
  assert.equal(handle.diagnostics().installed, false)
})

test('installing over an existing own property chains to it and restores it', async () => {
  const gateway = new FakeTypertGateway()
  const outerCalls = []
  const protoDispatch = FakeTypertGateway.prototype.dispatchRpc
  const outer = function (endpoint, payload, signal, peer) {
    outerCalls.push({ endpoint, payload })
    return protoDispatch.call(this, endpoint, payload, signal, peer)
  }
  gateway.dispatchRpc = outer
  const relay = createFakeRelay()
  const { handle } = install(gateway, relay)
  await gateway.rpcBridge('session/rename', { args: { request: { sessionId: 'S', title: 'x' } } }, undefined, undefined)
  assert.equal(outerCalls.length, 1, 'the pre-existing wrapper sits in front of the prototype')
  assert.equal(gateway.rpcCalls.length, 1)

  // A remote call stacking over the outer wrapper: our wrap forwards, the
  // outer wrapper is not consulted.
  await gateway.rpcBridge('session/page', { args: { request: { address: { kind: 'session', sessionId: VIRTUAL_ID } } } }, undefined, undefined)
  assert.equal(outerCalls.length, 1)
  assert.equal(relay.invokes.length, 1)

  handle.uninstall()
  assert.equal(gateway.dispatchRpc, outer, 'exactly the saved value is restored')
  await gateway.rpcBridge('session/rename', { args: { request: { sessionId: 'S2', title: 'y' } } }, undefined, undefined)
  assert.equal(outerCalls.length, 2, 'the outer wrapper still works after our uninstall')
  assert.equal(gateway.rpcCalls.length, 2)
})

test('uninstall leaves a LATER wrapper alone and goes inert underneath it', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  const { handle } = install(gateway, relay)
  // Another plugin wraps OVER our dispatchRpc after we installed.
  const laterCalls = []
  const ours = gateway.dispatchRpc
  const later = function (endpoint, payload, signal, peer) {
    laterCalls.push({ endpoint })
    return ours.call(this, endpoint, payload, signal, peer)
  }
  gateway.dispatchRpc = later

  handle.uninstall()
  assert.equal(gateway.dispatchRpc, later, 'the later wrapper stays in place')
  assert.equal(Object.prototype.hasOwnProperty.call(gateway, 'openWireStream'), false, 'the untouched property is still cleaned up')

  // Our inert wrap passthrough: a VIRTUAL id now reaches the LOCAL gateway
  // instead of being forwarded — the interception is out of the business.
  await gateway.rpcBridge('session/page', { args: { request: { address: { kind: 'session', sessionId: VIRTUAL_ID } } } }, undefined, undefined)
  assert.equal(laterCalls.length, 1, 'the later wrapper stayed in the path')
  assert.equal(gateway.rpcCalls.length, 1, 'the call reached the local prototype')
  assert.equal(relay.invokes.length, 0, 'nothing was forwarded')
})

test('CLIENT_METHOD_FIELDS and OPTIONAL_CLIENT_METHOD_FIELDS match RELAY_METHODS', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'relay-access.js'), 'utf8')
  const serverTable = {}
  const serverOptionalTable = {}
  const parseList = (src) => src
    .split(',')
    .map((raw) => raw.trim().replace(/^'|'$/g, ''))
    .filter(Boolean)
  for (const [, endpoint, fieldsSrc, optionalSrc] of source.matchAll(/^    '([a-zA-Z$/]+)': \{ fields: \[([^\]]*)\](?:, optionalFields: \[([^\]]*)\])?/gm)) {
    serverTable[endpoint] = parseList(fieldsSrc)
    if (optionalSrc !== undefined) {
      serverOptionalTable[endpoint] = parseList(optionalSrc)
    }
  }
  assert.ok(Object.keys(serverTable).length >= 20, `the regex still finds the server table (${Object.keys(serverTable).length} entries)`)
  assert.deepEqual(CLIENT_METHOD_FIELDS, serverTable)
  assert.deepEqual(OPTIONAL_CLIENT_METHOD_FIELDS, serverOptionalTable)
  assert.deepEqual(serverOptionalTable['subagents/prompt'], ['request.parentSessionId'])
  assert.deepEqual(serverOptionalTable['workspace/insertSessionBefore'], ['request.beforeSessionId'])
  // T41a: the NEW field types are compared too — string equality would hide a
  // typo only if both sides misspelled it the same way, so pin the shapes the
  // registry grew by name.
  assert.deepEqual(serverTable['terminal/create'], ['agentId'])
  assert.deepEqual(serverTable['terminal/list'], ['sessionId'])
  assert.deepEqual(serverTable['terminal/retain'], ['sessionId'])
  assert.deepEqual(serverTable['workspaceFiles/list'], ['workspaceFileScopeId'])
  assert.deepEqual(serverTable['sessionFeedback/record'], ['request.sessionId'])
  assert.deepEqual(serverTable['subagents/prompt'], ['request.childSessionId'])
  assert.deepEqual(serverTable['subagents/selectModelByUser'], ['request.childSessionId'])
  assert.deepEqual(serverTable['subagents/interruptByParent'], ['parentSessionId', 'childSessionId'])
  assert.deepEqual(serverTable['subagents/interruptByUser'], ['childSessionId'])
  assert.deepEqual(serverTable['workspaceFiles/search'], ['workspaceFileScopeId'])
  assert.deepEqual(serverTable['officeKit/render'], ['workspaceFileScopeId'])
  assert.deepEqual(serverTable['terminal/watch'], ['sessionId'])
  assert.deepEqual(serverTable['userQuestions/holdTimeout'], ['agentId'])
  assert.deepEqual(serverTable['userQuestions/watchTimeout'], ['agentId'])
  assert.deepEqual(serverTable['workspace/deleteSession'], ['request.sessionId'])
  // Every field either table names is one of the known field types — a typo
  // on either side fails here instead of silently matching itself.
  const KNOWN = new Set([
    'request.sessionId', 'request.address', 'request.parentSessionId', 'request.childSessionId', 'request.beforeSessionId', 'request.workspaceId',
    'parentSessionId', 'childSessionId', 'sessionId', 'workspaceFileScopeId', 'agentId',
  ])
  for (const fields of [...Object.values(serverTable), ...Object.values(serverOptionalTable)]) {
    for (const field of fields) assert.ok(KNOWN.has(field), `unknown field type: ${field}`)
  }
})

test('0.3.0-rc.3: question deadline remotes are bridged with session-scoped fields', () => {
  assert.deepEqual(CLIENT_METHOD_FIELDS['userQuestions/holdTimeout'], ['agentId'])
  assert.deepEqual(CLIENT_METHOD_FIELDS['userQuestions/watchTimeout'], ['agentId'])
  assert.equal(isRemoteWrite('userQuestions/holdTimeout'), true)
  assert.equal(isRemoteWrite('userQuestions/watchTimeout'), false)
})

test('diagnostics reports the shape verdict, the self-check and the failure ring', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  const { handle } = install(gateway, relay)
  handle.noteSelfCheck({ ok: true })
  await gateway.rpcBridge('schedule/update', { args: { request: { id: 's1', sessionId: VIRTUAL_ID } } }, undefined, undefined)
  await gateway.rpcBridge('session/page', { args: { request: { address: { kind: 'session', sessionId: toVirtual('ffffffff', 's') } } } }, undefined, undefined)
  const diagnostics = handle.diagnostics()
  assert.equal(diagnostics.installed, true)
  assert.equal(diagnostics.shape.ok, true)
  assert.deepEqual(diagnostics.selfCheck, { ok: true })
  assert.deepEqual(diagnostics.recentFailures.map((f) => [f.endpoint, f.code]), [
    ['schedule/update', 'remote-unsupported'],
    ['session/page', 'remote-mismatch'],
  ])
  for (const failure of diagnostics.recentFailures) assert.match(failure.time, /^\d{4}-\d{2}-\d{2}T/)
  // The ring caps at 20.
  for (let i = 0; i < 25; i += 1) {
    await gateway.rpcBridge('session/page', { args: { request: { address: { kind: 'session', sessionId: toVirtual('ffffffff', 's') } } } }, undefined, undefined)
  }
  assert.equal(handle.diagnostics().recentFailures.length, 20)
  // An envelope failure ALSO lands in the ring (a relay refusal is a remote
  // call failure like any other) — and its envelope carries the host-mandated
  // `details` object: dsh-client-connection refuses a failure without one, so
  // the forwardInvoke catch branch must not skip it.
  relay.invokeThrow = new RelayError('not-shared')
  const thrown = await gateway.rpcBridge('session/page', { args: { request: { address: { kind: 'session', sessionId: VIRTUAL_ID } } } }, undefined, undefined)
  assert.equal(thrown.ok, false)
  assert.deepEqual(thrown.error.details, {}, 'the catch-branch envelope carries details: {}')
  assert.equal(thrown.error.message, '远程已关闭', 'a closed session reads like the banner, not the bare code (T73)')
  const ring = handle.diagnostics().recentFailures
  assert.equal(ring[ring.length - 1].code, 'not-shared')
  handle.uninstall()
})

test('validation-refused remote calls land in incompatibleCalls (T42)', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  const { handle } = install(gateway, relay)
  // A server-side parameter validation refusal travels as the gateway's DSH
  // code through a 200 {ok:false} envelope.
  relay.invokeThrow = new RelayError('gateway/arguments-invalid', 'args fields do not match the descriptor')
  await gateway.rpcBridge('session/page', { args: { request: { address: { kind: 'session', sessionId: VIRTUAL_ID } } } }, undefined, undefined)
  // The stream route records through the same funnel.
  relay.streamThrow = new RelayError('gateway/input-invalid', 'wire field "request" failed boundary validation')
  await (async () => { try { for await (const f of gateway.wireTap('session/follow', { args: { request: { address: { kind: 'session', sessionId: VIRTUAL_ID } } } }, undefined, undefined, undefined, { signal: undefined })) void f } catch {} })()
  const diagnostics = handle.diagnostics()
  assert.deepEqual(diagnostics.incompatibleCalls.map((c) => [c.endpoint, c.code]), [
    ['session/page', 'gateway/arguments-invalid'],
    ['session/follow', 'gateway/input-invalid'],
  ])
  for (const call of diagnostics.incompatibleCalls) {
    assert.equal(typeof call.time, 'number', 'the settings view renders epoch milliseconds directly')
    assert.ok(Number.isFinite(call.time))
  }
  handle.uninstall()
})

test('non-validation refusals never enter the incompatible ring (T42, T42-fix)', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  const { handle } = install(gateway, relay)
  for (const code of ['not-shared', 'remote-mismatch', 'offline', 'gateway/cancelled', 'internal', 'gateway/result-invalid']) {
    relay.invokeThrow = new RelayError(code)
    await gateway.rpcBridge('session/page', { args: { request: { address: { kind: 'session', sessionId: VIRTUAL_ID } } } }, undefined, undefined)
  }
  // `gateway/invocation-unavailable` DOES count (T42-fix): the client called
  // an endpoint an older server does not export — a version symptom. But
  // `gateway/result-invalid` does NOT: it only flags a stream method that
  // returned no iterable (a server implementation bug), and the gateway
  // schema-validates no results, so result-shape drift is invisible there.
  relay.invokeThrow = new RelayError('gateway/invocation-unavailable')
  await gateway.rpcBridge('session/page', { args: { request: { address: { kind: 'session', sessionId: VIRTUAL_ID } } } }, undefined, undefined)
  const diagnostics = handle.diagnostics()
  assert.equal(diagnostics.recentFailures.length, 7, 'the general ring holds every failure')
  assert.deepEqual(diagnostics.incompatibleCalls.map((c) => c.code), ['gateway/invocation-unavailable'])
  handle.uninstall()
})

test('the incompatible ring caps at 50 (T42)', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  const { handle } = install(gateway, relay)
  relay.invokeThrow = new RelayError('gateway/arguments-invalid')
  for (let i = 0; i < 55; i += 1) {
    await gateway.rpcBridge('session/page', { args: { request: { address: { kind: 'session', sessionId: VIRTUAL_ID } } } }, undefined, undefined)
  }
  const calls = handle.diagnostics().incompatibleCalls
  assert.equal(calls.length, 50)
  assert.equal(calls[calls.length - 1].endpoint, 'session/page')
  handle.uninstall()
})

test('behaviorSelfCheck demands a baseline first frame and counts on the wrap', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  const { handle } = install(gateway, relay)
  const outcome = await behaviorSelfCheck(gateway)
  assert.deepEqual(outcome, { ok: true })
  assert.equal(handle.wrappedCalls().openWireStream, 1, 'the wrap served the probe stream')
  assert.equal(gateway.streamCalls.length, 1)
  assert.equal(gateway.streamCalls[0].endpoint, 'workspace/follow')
  assert.equal(gateway.streamCalls[0].signal.aborted, true, 'the probe tears its subscription down')
  handle.uninstall()

  const wrong = new FakeTypertGateway({ stream: { 'workspace/follow': [{ type: 'ready' }] } })
  const bad = await behaviorSelfCheck(wrong)
  assert.equal(bad.ok, false)
  assert.match(bad.reason, /baseline/)

  // spike §4.1: a baseline whose value.items is not an array is not a
  // workspace feed — one fault at a time (frame type is fine here).
  const noItems = new FakeTypertGateway({ stream: { 'workspace/follow': [{ type: 'baseline', value: {} }] } })
  const items = await behaviorSelfCheck(noItems)
  assert.equal(items.ok, false)
  assert.match(items.reason, /value\.items/)

  const hanging = new FakeTypertGateway({
    stream: { 'workspace/follow': new Error('unused') },
  })
  // A stream that never yields must hit the timeout, not hang startup.
  hanging.openWireStream = function () {
    this.streamCalls.push({ endpoint: 'workspace/follow' })
    const signal = arguments[4]
    return (async function* () {
      await new Promise((resolve, reject) => { signal.addEventListener('abort', () => reject(new Error('aborted'))); })
      yield { type: 'baseline' }
    })()
  }
  const slow = await behaviorSelfCheck(hanging, { timeoutMs: 80 })
  assert.equal(slow.ok, false)
  assert.match(slow.reason, /timeout|failed/u)
})

function makeSelfCheckTarget(streamSpec) {
  const gateway = new FakeTypertGateway({ stream: streamSpec })
  const relay = createFakeRelay()
  const { handle } = install(gateway, relay)
  return { gateway, handle }
}

/**
 * The runSelfCheck retry timer is unref()ed (a disposed plugin must not hold
 * a live process open for the delay), so a test awaiting nothing but that
 * timer lets the event loop drain — node:test then cancels the case with
 * "Promise resolution is still pending". A short ref'd keepalive stands in
 * for the production process's own live handles: an unref'd timer still
 * FIRES on schedule as long as any other handle exists.
 */
async function withLoopKeepalive(ms, run) {
  const keepalive = setTimeout(() => {}, ms)
  try {
    return await run()
  } finally {
    clearTimeout(keepalive)
  }
}

test('runSelfCheck passes when OTHER streams run concurrently (the probe is judged by identity, not by count)', async () => {
  const { gateway, handle } = makeSelfCheckTarget(undefined)
  // The UI opens its own local stream while the probe runs: both enter the
  // wrap, and the verdict must come from the probe payload ALONE — neither
  // an absolute count nor a delta, either of which could mistake the UI's
  // traffic for (or against) the probe.
  const pending = runSelfCheck(gateway, { handle, retryDelayMs: 1 })
  void drained(gateway.wireTap('workspace/follow', { args: {} }, undefined, undefined, undefined, { signal: undefined }))
  const result = await pending
  assert.deepEqual(result, { ok: true })
  assert.deepEqual(handle.diagnostics().selfCheck, { ok: true })
  assert.ok(handle.wrappedCalls().openWireStream >= 2, 'both the probe and the concurrent stream entered the wrap')
  handle.uninstall()
})

test('runSelfCheck retries ONCE and recovers from a transient first failure', async () => {
  // Fault isolated to the FIRST attempt: the wire answers `ready` once,
  // then a proper baseline. The retry must see the healthy stream.
  let opens = 0
  const gateway = new FakeTypertGateway({ stream: {} })
  gateway.wireStream = {
    // Looks the instance method up AT CALL TIME (gateway.openWireStream),
    // so the wrap is reached on every attempt — only the frames differ.
    open(endpoint, payload, uplink, peer, signal) {
      opens += 1
      gateway.spec.stream['workspace/follow'] = opens === 1 ? [{ type: 'ready' }] : [{ type: 'baseline', value: { items: [] } }]
      return gateway.openWireStream(endpoint, payload, uplink, peer, signal, { signal })
    },
  }
  const relay = createFakeRelay()
  const { handle } = install(gateway, relay)
  const result = await withLoopKeepalive(200, () => runSelfCheck(gateway, { handle, retryDelayMs: 5 }))
  assert.deepEqual(result, { ok: true })
  assert.equal(opens, 2, 'exactly one retry')
  assert.equal(handle.diagnostics().installed, true, 'a recovered self-check keeps the interception')
  handle.uninstall()
})

test('runSelfCheck fault A: the wrap is bypassed (closure-bound wire adapter)', async () => {
  // ONE fault only: wireStream.open calls the prototype directly (never the
  // wrap), frames are perfectly healthy baselines — the stream looks great,
  // the wrap was never reached.
  const gateway = new FakeTypertGateway({ stream: { 'workspace/follow': [{ type: 'baseline', value: { items: [] } }] } })
  gateway.wireStream = {
    open: (endpoint, payload, uplink, peer, signal) =>
      FakeTypertGateway.prototype.openWireStream.call(gateway, endpoint, payload, uplink, peer, signal, { signal: undefined }),
  }
  const relay = createFakeRelay()
  const { handle } = install(gateway, relay)
  const result = await withLoopKeepalive(200, () => runSelfCheck(gateway, { handle, retryDelayMs: 1 }))
  assert.equal(result.ok, false)
  assert.match(result.reason, /bypassed the wrapper/)
  assert.equal(handle.diagnostics().installed, false, 'two failed runs uninstall')
  assert.equal(handle.diagnostics().selfCheck.ok, false)
})

test('runSelfCheck fault A: a concurrent UI stream does not mask a bypassed probe', async () => {
  // The old counter-delta check read ANY wrapper entry above the baseline,
  // so a stream the UI opened while the probe ran would vouch for a wire
  // adapter that routes around the wrapper. Here the probe rides the
  // prototype (bypassed) while a healthy local stream DOES enter the wrap —
  // the probe payload is judged by identity, so this must still fail.
  const gateway = new FakeTypertGateway({ stream: { 'workspace/follow': [{ type: 'baseline', value: { items: [] } }] } })
  gateway.wireStream = {
    open: (endpoint, payload, uplink, peer, signal) =>
      FakeTypertGateway.prototype.openWireStream.call(gateway, endpoint, payload, uplink, peer, signal, { signal: undefined }),
  }
  const relay = createFakeRelay()
  const { handle } = install(gateway, relay)
  const pending = runSelfCheck(gateway, { handle, retryDelayMs: 1 })
  void drained(gateway.wireTap('workspace/follow', { args: {} }, undefined, undefined, undefined, { signal: undefined }))
  const result = await withLoopKeepalive(200, () => pending)
  assert.equal(result.ok, false)
  assert.match(result.reason, /bypassed the wrapper/)
  assert.equal(handle.diagnostics().installed, false, 'two failed runs uninstall')
})

test('runSelfCheck does not retry after the interception was uninstalled mid-check', async () => {
  // The first attempt fails on the frame shape; the plugin is disposed during
  // the retry delay. The retry must never run (no second probe against the
  // now-unwrapped gateway), the verdict must stay unrecorded, and the removal
  // must not be announced — it was not ours.
  let opens = 0
  const gateway = new FakeTypertGateway({ stream: { 'workspace/follow': [{ type: 'ready' }] } })
  gateway.wireStream = {
    open(endpoint, payload, uplink, peer, signal) {
      opens += 1
      return gateway.openWireStream(endpoint, payload, uplink, peer, signal, { signal })
    },
  }
  const relay = createFakeRelay()
  const logging = makeLog()
  const handle = installIntercept({ raw: gateway, relay, getServerId: () => SERVER_ID, log: logging.log })
  const result = await withLoopKeepalive(200, async () => {
    const pending = runSelfCheck(gateway, { handle, retryDelayMs: 30, log: logging.log })
    await flushAsync()
    handle.uninstall()
    return pending
  })
  assert.equal(result.ok, false)
  assert.equal(opens, 1, 'the probe ran once — the retry never opened a stream')
  assert.equal(handle.diagnostics().selfCheck, undefined, 'an uninstalled check records no verdict')
  assert.ok(
    !logging.lines.some(([format]) => String(format).includes('interception removed')),
    logging.lines.map(String).join('|'),
  )
})

test('runSelfCheck fault B: the first frame is not a baseline', async () => {
  // ONE fault only: the wrap IS reached (counter moves), but the first
  // frame answers `ready` on every attempt.
  const { gateway, handle } = makeSelfCheckTarget({ 'workspace/follow': [{ type: 'ready' }] })
  const result = await withLoopKeepalive(200, () => runSelfCheck(gateway, { handle, retryDelayMs: 1 }))
  assert.equal(result.ok, false)
  assert.match(result.reason, /baseline/)
  assert.equal(handle.diagnostics().installed, false, 'two failed runs uninstall')
  assert.ok(handle.wrappedCalls().openWireStream >= 2, 'the wrap was entered by both attempts')
})

const INDEX_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'index.js')).href

/** Fake cordis context whose inject EXECUTES (services must all be present),
 * recording webServer registrations and effect disposers like
 * role-wiring.test.cjs's tightInject. The RECORDING webServer is the default
 * service — inside an inject callback `webServer` resolves to the service
 * passed in, so a stub there would silently drop registrations. */
function makeWiringCtx(services = {}) {
  const effects = []
  const warns = []
  const infos = []
  const registered = []
  const webServer = { register(route) { registered.push(route); return () => {} } }
  const provided = { webServer, ...services }
  const ctx = {
    plugin() {},
    on() { return () => {} },
    effect(fn) { const out = fn(); if (typeof out === 'function') effects.push(out); return out },
    inject(deps, cb, inheritedDeps = []) {
      if (!deps.every((d) => provided[d] !== undefined)) return
      const mergedDeps = [...inheritedDeps, ...deps]
      const target = {
        get: (name) => provided[name],
        reflect: { get: (name) => provided[name] },
        inject: (subDeps, subCb) => ctx.inject(subDeps, subCb, mergedDeps),
        effect: (inner) => { const out = inner(); if (typeof out === 'function') effects.push(out); return out },
      }
      const scoped = new Proxy(target, {
        get(t, prop) {
          if (typeof prop === 'symbol' || prop in t) return Reflect.get(t, prop)
          if (mergedDeps.includes(prop)) return provided[prop]
          throw new Error(`cannot get property "${String(prop)}" without inject`)
        },
      })
      cb(scoped)
    },
    logger: {
      warn: (...args) => warns.push(args),
      info: (...args) => infos.push(args),
    },
    webServer,
  }
  return { ctx, effects, warns, infos, registered }
}

/** Serve the FIRST registered route (the client prefix) on a real socket and
 * GET one path, answering the parsed JSON body. */
function serveOnce(registered, requestPath) {
  const route = registered.find((r) => r.kind === 'prefix')
  assert.ok(route, 'the client route prefix is registered')
  const server = http.createServer((req, res) => { void route.handler(req, res) })
  return new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      http.get({ host: '127.0.0.1', port, path: requestPath }, (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          void closeServerGracefully(server).finally(() => {
            try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch (error) { reject(error) }
          })
        })
      }).on('error', reject)
    })
  })
}

test('the wiring installs on a good gateway and the status route surfaces it', async () => {
  const { apply } = await import(INDEX_URL)
  const gateway = new FakeTypertGateway()
  // The wiring builds its OWN relay client from the row; the fake services
  // only need webServer + connection + typertGateway. The row carries no
  // credentials, so the startup connect() stays silently unpaired.
  const { ctx, effects, registered } = makeWiringCtx({ connection: { admit: () => ({}) }, typertGateway: { [symbols.original]: gateway } })
  apply(ctx, { role: 'client' })
  assert.equal(Object.prototype.hasOwnProperty.call(gateway, 'openWireStream'), true)
  assert.equal(Object.prototype.hasOwnProperty.call(gateway, 'dispatchRpc'), true)

  const status = await serveOnce(registered, '/_dsh/zen-remote/client/status')
  assert.equal(status.state, 'unpaired', 'the row is unpaired — the intercept rides along anyway')
  assert.equal(status.intercept.installed, true)
  assert.equal(status.intercept.shape.ok, true)
  assert.equal(typeof status.intercept.recentFailures, 'object')

  // The self-check runs async: give it a beat, then confirm it landed.
  await flushAsync()
  const settled = await serveOnce(registered, '/_dsh/zen-remote/client/status')
  assert.deepEqual(settled.intercept.selfCheck, { ok: true })

  // Disposal uninstalls: the recorded effect disposers include the intercept's.
  for (const disposer of effects) disposer()
  assert.equal(Object.prototype.hasOwnProperty.call(gateway, 'openWireStream'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(gateway, 'dispatchRpc'), false)
})

test('the wiring uninstalls when the self-check fails (unreachable wrap)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { apply } = await import(INDEX_URL)
  const gateway = new FakeTypertGateway()
  gateway.wireStream = {
    open: (endpoint, payload, uplink, peer, signal) =>
      FakeTypertGateway.prototype.openWireStream.call(gateway, endpoint, payload, uplink, peer, signal, { signal }),
  }
  gateway.spec = { stream: { 'workspace/follow': [{ type: 'ready' }] } }
  const { ctx, effects, registered } = makeWiringCtx({ connection: { admit: () => ({}) }, typertGateway: { [symbols.original]: gateway } })
  apply(ctx, { role: 'client' })
  assert.equal(Object.prototype.hasOwnProperty.call(gateway, 'openWireStream'), true, 'installed while the self-check is in flight')
  await flushAsync()
  t.mock.timers.tick(3_500)
  await flushAsync()
  t.mock.timers.reset()
  assert.equal(Object.prototype.hasOwnProperty.call(gateway, 'openWireStream'), false, 'a doubly failed self-check removes the wrap')
  const status = await serveOnce(registered, '/_dsh/zen-remote/client/status')
  assert.equal(status.intercept.installed, false)
  assert.equal(status.intercept.selfCheck.ok, false)
  for (const disposer of effects) disposer()
})

const { FILE_UPLOAD_PATH, SESSION_EXPORT_PATH } = require('../lib/fetch-route-intercept.js')

/** A fake connection service with the raw instance the wiring unwraps: an
 * admit wall plus a fetchRoutes Map carrying the two entries the wrap gates
 * on. The upload route records what reached it. */
function makeFakeConnectionService(uploadEntry) {
  const seen = []
  const routes = new Map()
  if (uploadEntry !== undefined) routes.set(FILE_UPLOAD_PATH, uploadEntry)
  routes.set(SESSION_EXPORT_PATH, {
    methods: new Set(['GET', 'HEAD']),
    requestBody: 'buffered',
    fetch: async (request) => {
      seen.push(request)
      return new Response('local-export')
    },
  })
  const raw = {
    admit: () => ({}),
    fetchRoutes: routes,
  }
  return { proxy: { [symbols.original]: raw, admit: raw.admit }, raw, routes, seen }
}

function uploadEntryOf(fetch) {
  return {
    methods: new Set(['POST']),
    requestBody: 'streaming',
    fetch,
  }
}

const uploadRequestOf = (sessionId) =>
  new Request(`http://dsh.internal/api/session/uploadFileBinary?sessionId=${encodeURIComponent(sessionId)}&name=x.bin`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: Buffer.from('bytes'),
    duplex: 'half',
  })

test('T51: the fetch-route wiring installs beside the typert wrap and the status route surfaces it', async () => {
  const { apply } = await import(INDEX_URL)
  const gateway = new FakeTypertGateway()
  const uploadSeen = []
  const connection = makeFakeConnectionService(
    uploadEntryOf(async (request) => {
      uploadSeen.push(request)
      return new Response('local-upload')
    }),
  )
  const originalExportFetch = connection.routes.get(SESSION_EXPORT_PATH).fetch
  const originalUploadFetch = connection.routes.get(FILE_UPLOAD_PATH).fetch
  const { ctx, effects, registered } = makeWiringCtx({
    connection: connection.proxy,
    fileUploads: {},
    typertGateway: { [symbols.original]: gateway },
  })
  apply(ctx, { role: 'client' })
  assert.notEqual(connection.routes.get(FILE_UPLOAD_PATH).fetch, uploadSeen, 'the entry is wrapped')

  // The status answer carries the new diagnostics block — the row is
  // unpaired, so the wrapper reports the offline refusal shape.
  const status = await serveOnce(registered, '/_dsh/zen-remote/client/status')
  assert.equal(status.fetchRouteIntercept.installed, true)
  assert.equal(status.fetchRouteIntercept.uploadWrapped, true)
  assert.equal(status.fetchRouteIntercept.exportWrapped, true)
  assert.equal(status.fetchRouteIntercept.shape.ok, true)

  // A virtual upload is refused locally with the UI-parseable envelope (the
  // MS-5 pool face: an id whose server the empty pool does not hold reads
  // remote-mismatch, still under T51-fix's 200 contract); a local id
  // reaches the original route untouched.
  const virtual = toVirtual(SERVER_ID, LOCAL_ID)
  const refused = await connection.routes.get(FILE_UPLOAD_PATH).fetch(uploadRequestOf(virtual))
  assert.equal(refused.status, 200)
  assert.equal((await refused.json()).error.code, 'remote-mismatch')
  assert.equal(uploadSeen.length, 0)
  const local = await connection.routes.get(FILE_UPLOAD_PATH).fetch(uploadRequestOf(LOCAL_ID))
  assert.equal(await local.text(), 'local-upload')
  assert.equal(uploadSeen.length, 1)
  const blocked = await connection.routes.get(SESSION_EXPORT_PATH).fetch(
    new Request(`http://dsh.internal/api/session.export?sessionId=${encodeURIComponent(virtual)}`, { method: 'HEAD' }),
  )
  assert.equal(blocked.status, 403)
  assert.equal(connection.seen.length, 0)

  // Disposal restores the exact original entries.
  for (const disposer of effects) disposer()
  assert.equal(connection.routes.get(FILE_UPLOAD_PATH).fetch, originalUploadFetch, 'the original upload fetch came back')
  assert.equal(connection.routes.get(SESSION_EXPORT_PATH).fetch, originalExportFetch, 'the original export fetch came back')
  // A disposed row answers without the block at all — the honest "nothing
  // is installed here" the typert diagnostics degrade to as well.
  const afterStatus = await serveOnce(registered, '/_dsh/zen-remote/client/status')
  assert.equal(afterStatus.fetchRouteIntercept, undefined)
})

test('T51-fix: a misshaped upload entry is refused for ITS route only; the rest installs and local behavior is identical', async () => {
  const { apply } = await import(INDEX_URL)
  const gateway = new FakeTypertGateway()
  // The upload entry is present but wrong (requestBody not "streaming" — a
  // reshaped future DSH): the structural shape still passes, the install
  // runs, the upload attach refuses (present-but-wrong never fixes itself,
  // no retry), and the healthy export route wraps anyway. The upload route
  // answers exactly as it did before the plugin existed — local and virtual
  // ids alike.
  const uploadSeen = []
  const connection = makeFakeConnectionService(undefined)
  connection.routes.set(FILE_UPLOAD_PATH, {
    methods: new Set(['POST']),
    requestBody: 'buffered',
    fetch: async (request) => {
      uploadSeen.push(request)
      return new Response('local-upload')
    },
  })
  const { ctx, effects, registered } = makeWiringCtx({
    connection: connection.proxy,
    fileUploads: {},
    typertGateway: { [symbols.original]: gateway },
  })
  apply(ctx, { role: 'client' })
  const status = await serveOnce(registered, '/_dsh/zen-remote/client/status')
  assert.equal(status.fetchRouteIntercept.installed, true, 'the structural gate passed')
  assert.equal(status.fetchRouteIntercept.uploadWrapped, false, 'the misshaped entry was never wrapped')
  assert.equal(status.fetchRouteIntercept.uploadPending, false, 'present-but-wrong does not retry')
  assert.ok(status.fetchRouteIntercept.uploadAttachRefused.includes('streaming'))
  assert.equal(status.fetchRouteIntercept.exportWrapped, true, 'the healthy route installed anyway')
  // The untouched upload route serves BOTH ids locally.
  const virtual = toVirtual(SERVER_ID, LOCAL_ID)
  const remote = await connection.routes.get(FILE_UPLOAD_PATH).fetch(uploadRequestOf(virtual))
  assert.equal(await remote.text(), 'local-upload')
  assert.equal(uploadSeen.length, 1)
  const local = await connection.routes.get(FILE_UPLOAD_PATH).fetch(uploadRequestOf(LOCAL_ID))
  assert.equal(await local.text(), 'local-upload')
  assert.equal(uploadSeen.length, 2)
  // The export refusal still works.
  const blocked = await connection.routes.get(SESSION_EXPORT_PATH).fetch(
    new Request(`http://dsh.internal/api/session.export?sessionId=${encodeURIComponent(virtual)}`, { method: 'HEAD' }),
  )
  assert.equal(blocked.status, 403)
  assert.equal(connection.seen.length, 0)
  for (const disposer of effects) disposer()
})

test('session/create rewrites the virtual workspaceId, drops sessionId, virtualizes the result id', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  relay.invokeValue = { sessionId: 'session-fresh', agentPreset: 'default' }
  const { handle } = install(gateway, relay)
  const workspaceVirtual = toVirtual(SERVER_ID, 'workspace-9f0')
  const args = { request: { workspaceId: workspaceVirtual, cwd: '/client/side', sessionId: 'session-chosen-locally' } }
  const envelope = await gateway.rpcBridge('session/create', { args }, undefined, undefined)
  assert.equal(envelope.ok, true)
  assert.deepEqual(envelope.value, { sessionId: toVirtual(SERVER_ID, 'session-fresh'), agentPreset: toVirtual(SERVER_ID, 'default') }, 'the minted id and preset travel virtualized')
  assert.deepEqual(relay.invokes, [{
    namespace: 'session',
    method: 'create',
    args: { request: { workspaceId: 'workspace-9f0', cwd: '/client/side' } },
    signal: undefined,
  }], 'the original workspace id travels, cwd rides as-is (the server discards it), and the caller-chosen session id is gone')
  assert.equal(args.request.workspaceId, workspaceVirtual, 'the caller arguments are never mutated')
  handle.uninstall()
})

test('session/create in a LOCAL workspace passes through untouched', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  const { handle } = install(gateway, relay)
  const args = { request: { workspaceId: 'local-workspace-uuid', cwd: '/tmp' } }
  await gateway.rpcBridge('session/create', { args }, undefined, undefined)
  assert.equal(relay.invokes.length, 0, 'nothing was forwarded')
  assert.equal(gateway.rpcCalls.length, 1, 'the local gateway answered')
  assert.deepEqual(gateway.rpcCalls[0].payload.args, args, 'a local create is not stripped of anything')
  handle.uninstall()
})

test('session/fork forwards the restored source id and virtualizes the child id', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  relay.invokeValue = { sessionId: 'session-forked' }
  const { handle } = install(gateway, relay)
  const envelope = await gateway.rpcBridge('session/fork', { args: { request: { sessionId: VIRTUAL_ID, atSeq: 12 } } }, undefined, undefined)
  assert.equal(envelope.ok, true)
  assert.deepEqual(envelope.value, { sessionId: toVirtual(SERVER_ID, 'session-forked') })
  assert.deepEqual(relay.invokes[0].args, { request: { sessionId: LOCAL_ID, atSeq: 12 } })
  handle.uninstall()
})

test('subagents calls rewrite BOTH id slots (request envelope and top level alike, T41a)', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  const { handle } = install(gateway, relay)

  // Both ids arrive VIRTUALIZED (the UI knows server sessions only through
  // session/follow snapshots, whose header.id is virtualized) — both are
  // restored before the call travels.
  await gateway.rpcBridge('subagents/prompt', {
    args: { request: { requestId: 'r1', parentSessionId: toVirtual(SERVER_ID, 'session-parent'), childSessionId: toVirtual(SERVER_ID, 'session-child'), mode: 'continuable', delivery: 'queue', content: [{ type: 'text', text: 'hi' }] } },
  }, undefined, undefined)
  assert.deepEqual(relay.invokes[0].args.request, {
    requestId: 'r1',
    parentSessionId: 'session-parent',
    childSessionId: 'session-child',
    mode: 'continuable',
    delivery: 'queue',
    content: [{ type: 'text', text: 'hi' }],
  }, 'parent AND child are restored inside the request envelope')

  await gateway.rpcBridge('subagents/interruptByParent', {
    args: { childSessionId: toVirtual(SERVER_ID, 'session-child'), parentSessionId: toVirtual(SERVER_ID, 'session-parent'), mode: 'continuable' },
  }, undefined, undefined)
  assert.deepEqual(relay.invokes[1].args, { childSessionId: 'session-child', parentSessionId: 'session-parent', mode: 'continuable' }, 'both TOP-LEVEL slots are restored')

  // 0.2.2-rc.2: only the child travels; a leftover parent id is unowned data
  // and is left alone (the interceptor only restores registered fields).
  await gateway.rpcBridge('subagents/interruptByUser', {
    args: { childSessionId: toVirtual(SERVER_ID, 'session-child') },
  }, undefined, undefined)
  assert.deepEqual(relay.invokes[2].args, { childSessionId: 'session-child' }, 'the single top-level child id is restored')

  await gateway.rpcBridge('subagents/prompt', {
    args: { request: { requestId: 'r2', childSessionId: toVirtual(SERVER_ID, 'session-child-only'), mode: 'continuable', delivery: 'queue', content: [{ type: 'text', text: 'hi' }] } },
  }, undefined, undefined)
  assert.deepEqual(relay.invokes[3].args.request, {
    requestId: 'r2',
    childSessionId: 'session-child-only',
    mode: 'continuable',
    delivery: 'queue',
    content: [{ type: 'text', text: 'hi' }],
  })

  // API-1: Mismatched parentSessionId & childSessionId across servers must be refused locally.
  const cross = await gateway.rpcBridge('subagents/prompt', {
    args: { request: { requestId: 'r3', parentSessionId: toVirtual(SERVER_ID, 'p'), childSessionId: toVirtual('eeeeeeee', 'c'), mode: 'continuable', delivery: 'queue', content: [] } },
  }, undefined, undefined)
  assert.equal(cross.ok, false)
  assert.equal(cross.error.code, 'remote-mismatch')
  handle.uninstall()
})

test('the agentId calls restore the top-level agentId and pass everything else through', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  relay.invokeValue = { receiptId: 'r-1', file: { attachmentId: 'a-1', name: 'x.png', bytes: 3 } }
  const { handle } = install(gateway, relay)

  const uploadArgs = { agentId: VIRTUAL_ID, request: { data: 'Zm9v', name: 'x.png' } }
  const uploaded = await gateway.rpcBridge('fileUploads/upload', { args: uploadArgs }, undefined, undefined)
  assert.equal(uploaded.ok, true)
  assert.equal(uploaded.value, relay.invokeValue, 'receipt and attachment ids are not session ids — untouched')
  assert.deepEqual(relay.invokes[0].args, { agentId: LOCAL_ID, request: { data: 'Zm9v', name: 'x.png' } })

  const refsArgs = { agentId: VIRTUAL_ID, query: 'src/' }
  await gateway.rpcBridge('fileReferences/list', { args: refsArgs }, undefined, undefined)
  assert.deepEqual(relay.invokes[1].args, { agentId: LOCAL_ID, query: 'src/' })
  handle.uninstall()
})

test('an unregistered agentId-located method with a virtual agentId is still refused', async () => {
  // The registry grew, but the deep-scan backstop has not loosened: a virtual
  // id anywhere outside the table never reaches the local gateway.
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  const { handle } = install(gateway, relay)
  const envelope = await gateway.rpcBridge('dynamicCordisRunner/invoke', { args: { agentId: VIRTUAL_ID, request: { code: 'x' } } }, undefined, undefined)
  assert.deepEqual(envelope, { ok: false, error: { code: 'remote-unsupported', message: '此功能暂不支持远程会话', details: {} } })
  assert.equal(relay.invokes.length, 0)
  assert.equal(gateway.rpcCalls.length, 0)
  handle.uninstall()
})

test('rewriteRemoteEventFrame: waterfall ids go virtual in place, status goes virtual, ready and other emits drop', () => {
  const waterfall = {
    type: 'waterfall',
    event: 'approval/request',
    eventId: EVT('1'),
    agentId: LOCAL_ID,
    request: { toolName: 'Bash', callId: 'c1', reason: 'needs approval' },
  }
  // Exact-keys discipline (the client face validates every variant with
  // hasExactRemoteEventKeys): the rewrite renames IN PLACE, adds nothing.
  assert.deepEqual(rewriteRemoteEventFrame(waterfall, SERVER_ID), {
    type: 'waterfall',
    event: 'approval/request',
    eventId: toVirtual(SERVER_ID, EVT('1')),
    agentId: VIRTUAL_ID,
    request: { toolName: 'Bash', callId: 'c1', reason: 'needs approval' },
  })
  assert.deepEqual(
    rewriteRemoteEventFrame({ type: 'cancel', eventId: EVT('2') }, SERVER_ID),
    { type: 'cancel', eventId: toVirtual(SERVER_ID, EVT('2')) },
  )
  // The remote ready frame: dropped — the UI's stream opened with the LOCAL
  // ready, and a second one fails the client face's frame parser (plus it
  // carries the server's clientId/host, which the UI must never need).
  assert.equal(rewriteRemoteEventFrame({ type: 'ready', clientId: 'srv', host: { home: '/srv' } }, SERVER_ID), null)
  // T75: the ONE emit that crosses — a session's running flip. The id goes
  // virtual, the boolean passes through; a NEW frame leaves, never the
  // host's object.
  const status = { type: 'emit', event: 'api-session/status', args: [LOCAL_ID, true] }
  assert.deepEqual(rewriteRemoteEventFrame(status, SERVER_ID), {
    type: 'emit',
    event: 'api-session/status',
    args: [VIRTUAL_ID, true],
  })
  assert.deepEqual(rewriteRemoteEventFrame({ ...status, args: [LOCAL_ID, false] }, SERVER_ID), {
    type: 'emit',
    event: 'api-session/status',
    args: [VIRTUAL_ID, false],
  })
  // Every other emit is dropped outright (T32-fix): server-wide state the UI
  // must never mistake for local sessions.
  const emit = { type: 'emit', event: 'api-session/added', args: [{ sessionId: 's', title: '服务端会话' }] }
  assert.equal(rewriteRemoteEventFrame(emit, SERVER_ID), null)
  // Everything the client face's parseRemoteEventFrame would refuse is
  // dropped BEFORE the UI sees it (T32-fix2, mirroring the server's own
  // forwardable-shape gate): a malformed frame would fail the UI's whole
  // $events generation and leave it failing and reconnecting in a loop.
  assert.equal(rewriteRemoteEventFrame({ type: 'waterfall', event: 'e', eventId: 3, agentId: 4, request: {} }, SERVER_ID), null, 'non-string ids')
  assert.equal(rewriteRemoteEventFrame({ type: 'waterfall', event: 'e', eventId: 'e1' }, SERVER_ID), null, 'missing fields')
  assert.equal(rewriteRemoteEventFrame({ ...waterfall, extra: 1 }, SERVER_ID), null, 'an extra field breaks exact keys')
  assert.equal(rewriteRemoteEventFrame({ ...waterfall, request: { toolName: 'a', agent: 'x' } }, SERVER_ID), null, 'request carrying agent')
  assert.equal(rewriteRemoteEventFrame({ type: 'nonsense', eventId: 'e1' }, SERVER_ID), null, 'unknown type')
  assert.equal(rewriteRemoteEventFrame('junk', SERVER_ID), null, 'not even an object')
  // The status emit obeys the same exact-keys discipline (T75).
  assert.equal(rewriteRemoteEventFrame({ ...status, extra: 1 }, SERVER_ID), null, 'status: an extra field breaks exact keys')
  assert.equal(rewriteRemoteEventFrame({ ...status, args: [LOCAL_ID, 'yes'] }, SERVER_ID), null, 'status: args[1] not boolean')
  assert.equal(rewriteRemoteEventFrame({ ...status, args: [LOCAL_ID, 1] }, SERVER_ID), null, 'status: args[1] a number')
  assert.equal(rewriteRemoteEventFrame({ ...status, args: [LOCAL_ID, true, 'x'] }, SERVER_ID), null, 'status: args length 3')
  assert.equal(rewriteRemoteEventFrame({ ...status, args: ['', true] }, SERVER_ID), null, 'status: empty session id')
  assert.equal(rewriteRemoteEventFrame({ ...status, args: [LOCAL_ID] }, SERVER_ID), null, 'status: args length 1')
  assert.equal(rewriteRemoteEventFrame({ ...status, args: LOCAL_ID }, SERVER_ID), null, 'status: args not an array')
  assert.equal(rewriteRemoteEventFrame({ type: 'emit', event: 'api-session/status', args: [LOCAL_ID, true], clientId: 'c' }, SERVER_ID), null, 'status: four keys')
})

// -- T41a: the panel long tail — goals, commands, presets, @ candidates, feedback,
// -- workspace files, and the terminal half; both field halves, results, and streams ----

test('the T41a agentId group restores the top-level agentId; candidates rows virtualize back', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  relay.invokeValue = [
    { mention: '@调试', sessionId: 'session-candidate', label: '调试登录', sameWorkspace: true, createdAt: 1 },
  ]
  const { handle } = install(gateway, relay)

  // goals/edit: only agentId is touched; the goal ref and request ride as-is.
  const goalArgs = { agentId: VIRTUAL_ID, ref: { id: 'goal-1', revision: 2 }, request: { objective: '发版' } }
  const goal = await gateway.rpcBridge('goals/edit', { args: goalArgs }, undefined, undefined)
  assert.equal(goal.ok, true)
  assert.deepEqual(relay.invokes[0].args, { agentId: LOCAL_ID, ref: { id: 'goal-1', revision: 2 }, request: { objective: '发版' } })

  // commands/execute: the slash line and attachments are not session data.
  await gateway.rpcBridge('commands/execute', { args: { agentId: VIRTUAL_ID, line: '/model deepseek-chat', submittedAttachments: [] } }, undefined, undefined)
  assert.deepEqual(relay.invokes[1].args, { agentId: LOCAL_ID, line: '/model deepseek-chat', submittedAttachments: [] })

  // agentPresets/select and the @ resolver travel the same way.
  await gateway.rpcBridge('agentPresets/select', { args: { agentId: VIRTUAL_ID, agentPreset: toVirtual(SERVER_ID, 'default') } }, undefined, undefined)
  await gateway.rpcBridge('sessionReferenceResolver/candidates', { args: { agentId: VIRTUAL_ID, query: '调试' } }, undefined, undefined)
  assert.deepEqual(relay.invokes[2].args, { agentId: LOCAL_ID, agentPreset: 'default' })
  assert.deepEqual(relay.invokes[3].args, { agentId: LOCAL_ID, query: '调试' })

  // The candidates RESULT carries OTHER sessions' ids — each row virtualized,
  // everything else in the row untouched.
  const candidates = await gateway.rpcBridge('sessionReferenceResolver/candidates', { args: { agentId: VIRTUAL_ID, query: '调试' } }, undefined, undefined)
  assert.deepEqual(candidates.value, [
    { mention: '@调试', sessionId: toVirtual(SERVER_ID, 'session-candidate'), label: '调试登录', sameWorkspace: true, createdAt: 1 },
  ])
  handle.uninstall()
})

test('sessionFeedback/record forwards request.sessionId and virtualizes the not-found error id', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  relay.invokeValue = { ok: false, error: { code: 'session-not-found', sessionId: 'session-gone' } }
  const { handle } = install(gateway, relay)
  const envelope = await gateway.rpcBridge('sessionFeedback/record', { args: { request: { sessionId: VIRTUAL_ID, category: 'other' } } }, undefined, undefined)
  assert.equal(envelope.ok, true)
  assert.deepEqual(envelope.value, { ok: false, error: { code: 'session-not-found', sessionId: toVirtual(SERVER_ID, 'session-gone') } })
  assert.deepEqual(relay.invokes[0].args, { request: { sessionId: LOCAL_ID, category: 'other' } })
  relay.invokeValue = { ok: true, value: { recorded: true } }
  const ok = await gateway.rpcBridge('sessionFeedback/record', { args: { request: { sessionId: VIRTUAL_ID } } }, undefined, undefined)
  assert.deepEqual(ok.value, { ok: true, value: { recorded: true } })
  handle.uninstall()
})

test('workspaceFiles calls restore the top-level workspaceFileScopeId; local scopes stay local', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  relay.invokeValue = { path: 'src', entries: [{ name: 'index.ts', type: 'file', size: 10 }], truncated: false }
  const { handle } = install(gateway, relay)
  const scopeVirtual = toVirtual(SERVER_ID, 'session-scope')
  const envelope = await gateway.rpcBridge('workspaceFiles/list', { args: { workspaceFileScopeId: scopeVirtual, path: 'src' } }, undefined, undefined)
  assert.equal(envelope.ok, true)
  assert.deepEqual(envelope.value, relay.invokeValue, 'listings carry no session ids — untouched')
  assert.deepEqual(relay.invokes[0].args, { workspaceFileScopeId: 'session-scope', path: 'src' })
  // A LOCAL scope id passes through to the local gateway untouched (the
  // forwarded list call above never reached it — rpcCalls holds locals only).
  await gateway.rpcBridge('workspaceFiles/stat', { args: { workspaceFileScopeId: 'session-local', path: '.' } }, undefined, undefined)
  assert.equal(relay.invokes.length, 1)
  assert.equal(gateway.rpcCalls.length, 1)
  assert.deepEqual(gateway.rpcCalls[0].payload.args, { workspaceFileScopeId: 'session-local', path: '.' })
  handle.uninstall()
})

test('workspaceFiles/readBytes restores the binary marker into a real Uint8Array (2026-10-14 fix)', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  // What the RELAY answers after the server half marked it: the JSON wire
  // shape (invoke-binary.ts) — a plain object no zod would accept as data.
  const bytes = new Uint8Array([0, 1, 250, 255, 128])
  relay.invokeValue = { data: { '$zr-u8': Buffer.from(bytes).toString('base64') }, path: 'pic.png' }
  const { handle } = install(gateway, relay)
  const scopeVirtual = toVirtual(SERVER_ID, 'session-scope')
  const envelope = await gateway.rpcBridge('workspaceFiles/readBytes', { args: { workspaceFileScopeId: scopeVirtual, path: 'pic.png' } }, undefined, undefined)
  assert.equal(envelope.ok, true)
  // The dispatchRpc envelope contract (dsh-api-gateway encodeRpcResult): the
  // typed array rides the ATTACHMENTS side channel, its value position is
  // null — that is what survives the background→browser bridge (2026-10-14
  // live-probed root cause of the remote image preview failure).
  assert.equal(envelope.value.data, null, 'the value position is null — bytes ride the attachment channel')
  assert.equal(envelope.value.path, 'pic.png')
  assert.ok(Array.isArray(envelope.attachments) && envelope.attachments.length === 1, 'exactly one attachment')
  assert.deepEqual(envelope.attachments[0].path, ['data'])
  assert.ok(envelope.attachments[0].bytes instanceof Uint8Array)
  assert.deepEqual(Array.from(envelope.attachments[0].bytes), Array.from(bytes))
  assert.deepEqual(relay.invokes[0].args, { workspaceFileScopeId: 'session-scope', path: 'pic.png' }, 'the scope id was restored for the relay as usual')
  handle.uninstall()
})

test('officeToPdf/render forwards with the restored workspaceFileScopeId and its PDF bytes as an attachment (2.2.6)', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0, 1, 254, 255])
  relay.invokeValue = {
    data: { '$zr-u8': Buffer.from(pdf).toString('base64') },
    absolutePath: '/srv/a/report.docx',
    version: 'v1',
    missingFonts: [],
    eof: true,
  }
  const { handle } = install(gateway, relay)
  const scopeVirtual = toVirtual(SERVER_ID, 'session-scope')
  const envelope = await gateway.rpcBridge(
    'officeToPdf/render',
    { args: { workspaceFileScopeId: scopeVirtual, path: 'report.docx', priority: 'foreground' } },
    undefined,
    undefined,
  )
  assert.equal(envelope.ok, true)
  assert.equal(envelope.value.data, null, 'the PDF bytes ride the attachment channel')
  assert.equal(envelope.value.absolutePath, '/srv/a/report.docx')
  assert.ok(Array.isArray(envelope.attachments) && envelope.attachments.length === 1)
  assert.deepEqual(envelope.attachments[0].path, ['data'])
  assert.deepEqual(Array.from(envelope.attachments[0].bytes), Array.from(pdf))
  assert.deepEqual(relay.invokes[0].args, {
    workspaceFileScopeId: 'session-scope',
    path: 'report.docx',
    priority: 'foreground',
  }, 'the virtual scope is restored to the server session id, path/priority pass verbatim')
  handle.uninstall()
})

test('officeKit/render (0.2.2-rc.2) forwards with the restored workspaceFileScopeId and its PDF bytes as an attachment', async () => {
  // Same shape as officeToPdf/render: the official document-preview plugin
  // now calls officeKit.render. Bytes still ride the attachment channel.
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0, 1, 254, 255])
  relay.invokeValue = {
    data: { '$zr-u8': Buffer.from(pdf).toString('base64') },
    absolutePath: '/srv/a/report.docx',
    version: 'v1',
    missingFonts: [],
    eof: true,
  }
  const { handle } = install(gateway, relay)
  const scopeVirtual = toVirtual(SERVER_ID, 'session-scope')
  const envelope = await gateway.rpcBridge(
    'officeKit/render',
    { args: { workspaceFileScopeId: scopeVirtual, path: 'report.docx', priority: 'foreground' } },
    undefined,
    undefined,
  )
  assert.equal(envelope.ok, true)
  assert.equal(envelope.value.data, null, 'the PDF bytes ride the attachment channel')
  assert.equal(envelope.value.absolutePath, '/srv/a/report.docx')
  assert.ok(Array.isArray(envelope.attachments) && envelope.attachments.length === 1)
  assert.deepEqual(envelope.attachments[0].path, ['data'])
  assert.deepEqual(Array.from(envelope.attachments[0].bytes), Array.from(pdf))
  assert.deepEqual(relay.invokes[0].args, {
    workspaceFileScopeId: 'session-scope',
    path: 'report.docx',
    priority: 'foreground',
  }, 'the virtual scope is restored to the server session id, path/priority pass verbatim')
  handle.uninstall()
})

test('terminal calls restore BOTH field halves: agentId for the PTY half, sessionId for retain/list', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  relay.invokeValue = { id: 'term-1', title: 'zsh', shell: { path: '/bin/zsh', args: [], name: 'zsh' }, cwd: '/srv', cols: 80, rows: 24, state: 'running', exitCode: null }
  const { handle } = install(gateway, relay)

  // create: agentId restored; the CLIENT-generated terminal id inside request
  // rides as-is (it is not a session id).
  const created = await gateway.rpcBridge('terminal/create', { args: { agentId: VIRTUAL_ID, request: { id: 'term-1', cols: 80, rows: 24 } } }, undefined, undefined)
  assert.equal(created.ok, true)
  assert.equal(created.value, relay.invokeValue, 'the terminal info carries no session id — untouched')
  assert.deepEqual(relay.invokes[0].args, { agentId: LOCAL_ID, request: { id: 'term-1', cols: 80, rows: 24 } })

  await gateway.rpcBridge('terminal/write', { args: { agentId: VIRTUAL_ID, id: 'term-1', attachmentId: 'att-9', data: 'ls\n' } }, undefined, undefined)
  assert.deepEqual(relay.invokes[1].args, { agentId: LOCAL_ID, id: 'term-1', attachmentId: 'att-9', data: 'ls\n' })
  await gateway.rpcBridge('terminal/close', { args: { agentId: VIRTUAL_ID, id: 'term-1' } }, undefined, undefined)
  assert.deepEqual(relay.invokes[2].args, { agentId: LOCAL_ID, id: 'term-1' })

  await gateway.rpcBridge('terminal/list', { args: { sessionId: VIRTUAL_ID } }, undefined, undefined)
  assert.deepEqual(relay.invokes[3].args, { sessionId: LOCAL_ID })
  await gateway.rpcBridge('terminal/retain', { args: { sessionId: VIRTUAL_ID, id: 'term-1' } }, undefined, undefined)
  assert.deepEqual(relay.invokes[4].args, { sessionId: LOCAL_ID, id: 'term-1' })

  // A LOCAL session keeps its terminals local — both halves (the five
  // forwarded calls above never touched the local gateway).
  await gateway.rpcBridge('terminal/environment', { args: { agentId: 'session-local' } }, undefined, undefined)
  await gateway.rpcBridge('terminal/list', { args: { sessionId: 'session-local' } }, undefined, undefined)
  assert.equal(relay.invokes.length, 5)
  assert.equal(gateway.rpcCalls.length, 2)
  handle.uninstall()
})

test('terminal/follow forwards as a stream with the restored agentId and passes frames through', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  relay.streamFrames = [
    { type: 'snapshot', sequence: 0, screen: '$ ', info: { id: 'term-1', title: 'zsh', cols: 80, rows: 24, state: 'running', exitCode: null } },
    { type: 'output', sequence: 1, data: 'hello\n' },
  ]
  const { handle } = install(gateway, relay)
  const frames = []
  for await (const frame of gateway.wireTap('terminal/follow', { args: { agentId: VIRTUAL_ID, id: 'term-1', attachmentId: 'att-9' } }, { add: () => {} }, undefined, undefined, { signal: undefined })) {
    frames.push(frame)
  }
  assert.deepEqual(frames, relay.streamFrames, 'snapshot/output frames carry no session id — untouched')
  assert.deepEqual(relay.streams, [{ namespace: 'terminal', method: 'follow', args: { agentId: LOCAL_ID, id: 'term-1', attachmentId: 'att-9' }, signal: undefined }])
  handle.uninstall()
})

test('workspaceFiles/changes forwards as a stream with the restored workspaceFileScopeId', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  relay.streamFrames = [{ kind: 'ready' }, { kind: 'change', change: { absolutePath: '/srv/src/index.ts', version: 'v2' } }]
  const { handle } = install(gateway, relay)
  const frames = []
  for await (const frame of gateway.wireTap('workspaceFiles/changes', { args: { workspaceFileScopeId: VIRTUAL_ID, path: '.' } }, { add: () => {} }, undefined, undefined, { signal: undefined })) {
    frames.push(frame)
  }
  assert.deepEqual(frames, relay.streamFrames)
  assert.deepEqual(relay.streams, [{ namespace: 'workspaceFiles', method: 'changes', args: { workspaceFileScopeId: LOCAL_ID, path: '.' }, signal: undefined }])
  handle.uninstall()
})

// 0.2.2 merged terminal/follow + write + resize into one stream whose uplink
// carries TerminalInput write/resize commands; the interceptor must hand the
// host inbox and its mux window to the relay instead of half-closing it, and
// must keep every refusal path half-closing it.

test('TA-2: terminal/attach forwards the host uplink and window to the relay; the downlink frames pass through', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  relay.streamFrames = [
    { type: 'snapshot', sequence: 0, screen: '$ ', writable: true, inputWindow: { maxBytes: 4096, frameOverheadBytes: 16 }, info: { id: 'term-1', title: 'zsh', cols: 80, rows: 24, state: 'running', exitCode: null } },
    { type: 'output', sequence: 1, data: '/srv\r\n' },
    { type: 'state', sequence: 2, state: 'running' },
    { type: 'ack', sequence: 1 },
  ]
  const { handle } = install(gateway, relay)
  const uplink = createFakeUplink()
  const uplinkWindow = { maxBytes: 4096, frameOverheadBytes: 16 }
  const frames = []
  for await (const frame of gateway.wireTap('terminal/attach', { args: { agentId: VIRTUAL_ID, id: 'term-1', attachmentId: 'att-9' } }, uplink, undefined, undefined, { signal: undefined }, uplinkWindow)) {
    frames.push(frame)
  }
  assert.deepEqual(frames, relay.streamFrames, 'snapshot/output/state/ack frames carry no session id — untouched')
  assert.equal(relay.streams.length, 1)
  assert.deepEqual(relay.streams[0].args, { agentId: LOCAL_ID, id: 'term-1', attachmentId: 'att-9' }, 'the virtual agentId was restored')
  assert.equal(relay.streams[0].options.uplink, uplink, 'the HOST inbox itself rides to relay.openStream — not a half-close')
  assert.deepEqual(relay.streams[0].options.uplinkWindow, uplinkWindow, 'the mux window rides through verbatim')
  assert.equal(uplink.returnCalled, false, 'the duplex uplink was NOT half-closed by the interceptor')
  handle.uninstall()
})

test('TA-2: the uplink window is shape-checked client-side too — garbage is dropped, an older host forwards the bare uplink', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  const { handle } = install(gateway, relay)
  const uplink = createFakeUplink()

  // A zero budget is not a window: dropped, never refused (the numbers are
  // the host's own contract with itself — the server re-checks the shape).
  gateway.wireTap('terminal/attach', { args: { agentId: VIRTUAL_ID, id: 'term-1', attachmentId: 'att-1' } }, uplink, undefined, undefined, { signal: undefined }, { maxBytes: 0, frameOverheadBytes: 8 })
  assert.deepEqual(relay.streams[0].options, { uplink }, 'maxBytes: 0 dropped the window')

  gateway.wireTap('terminal/attach', { args: { agentId: VIRTUAL_ID, id: 'term-1', attachmentId: 'att-1' } }, uplink, undefined, undefined, { signal: undefined }, { maxBytes: 4096.5, frameOverheadBytes: -1 })
  assert.deepEqual(relay.streams[1].options, { uplink }, 'fractional/negative values dropped the window')

  gateway.wireTap('terminal/attach', { args: { agentId: VIRTUAL_ID, id: 'term-1', attachmentId: 'att-1' } }, uplink, undefined, undefined, { signal: undefined }, 'junk')
  assert.deepEqual(relay.streams[2].options, { uplink }, 'a non-object window dropped')

  // An older host (the 5-argument open path) passes no window at all: the
  // bare uplink still forwards — the relay applies its own default window.
  gateway.wireTap('terminal/attach', { args: { agentId: VIRTUAL_ID, id: 'term-1', attachmentId: 'att-1' } }, uplink, undefined, undefined, { signal: undefined })
  assert.deepEqual(relay.streams[3].options, { uplink }, 'no window in, no window out — the uplink still forwards')
  handle.uninstall()
})

test('TA-2: terminal/attach opened offline refuses remote-offline at call time and releases the host uplink', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  const { handle } = install(gateway, relay)
  relay.transition('offline')
  const uplink = createFakeUplink()
  assert.throws(
    () => gateway.wireTap('terminal/attach', { args: { agentId: VIRTUAL_ID, id: 'term-1', attachmentId: 'att-1' } }, uplink, undefined, undefined, { signal: undefined }),
    (error) => error.code === 'remote-offline',
  )
  assert.deepEqual(relay.streams, [], 'nothing reached the relay')
  assert.equal(uplink.returnCalled, true, 'the refused open half-closed the host inbox instead of leaking it')
  assert.equal(handle.diagnostics().recentFailures.at(-1).endpoint, 'terminal/attach')
  assert.equal(handle.diagnostics().recentFailures.at(-1).code, 'remote-offline')
  handle.uninstall()
})

test('TA-2: terminal/attach aimed at a different server refuses remote-mismatch and releases the host uplink', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  const { handle } = install(gateway, relay)
  const uplink = createFakeUplink()
  const other = toVirtual('ffffffff', 'session-a')
  assert.throws(
    () => gateway.wireTap('terminal/attach', { args: { agentId: other, id: 'term-1', attachmentId: 'att-1' } }, uplink, undefined, undefined, { signal: undefined }),
    (error) => error.code === 'remote-mismatch',
  )
  assert.deepEqual(relay.streams, [])
  assert.equal(uplink.returnCalled, true, 'the validate refusal released the host inbox too')
  handle.uninstall()
})

test('TA-2: terminal/attach ends with unshared when the server closes the session remote', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  relay.streamThrow = new RelayError('unshared', 'shared session session-a was unshared (manual)')
  const { handle } = install(gateway, relay)
  const uplink = createFakeUplink()
  let thrown
  try {
    for await (const frame of gateway.wireTap('terminal/attach', { args: { agentId: VIRTUAL_ID, id: 'term-1', attachmentId: 'att-1' } }, uplink, undefined, undefined, { signal: undefined })) {
      void frame
    }
  } catch (error) {
    thrown = error
  }
  assert.ok(thrown instanceof Error && thrown.code === 'unshared', `expected unshared, got: ${thrown}`)
  assert.equal(thrown.isDSHRemoteError, true, 'the code survives the host wire because the error is marked')
  assert.deepEqual(handle.diagnostics().closedSessions, [{ sessionId: VIRTUAL_ID, reason: 'manual' }], 'the closure registered like every session-scoped stream')
  handle.uninstall()
})

test('candidates rows virtualize the mention URI together with sessionId (T41a-fix)', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  relay.invokeValue = [
    { sessionId: 'session-candidate', label: '调试', displayTitle: '调试登录', mention: `@[调试登录](${encodeSessionReferenceUri('session-candidate')})`, sameWorkspace: true, createdAt: 1 },
  ]
  const { handle } = install(gateway, relay)
  const envelope = await gateway.rpcBridge('sessionReferenceResolver/candidates', { args: { agentId: VIRTUAL_ID, query: '调试' } }, undefined, undefined)
  assert.equal(envelope.ok, true)
  assert.deepEqual(envelope.value, [
    { sessionId: toVirtual(SERVER_ID, 'session-candidate'), label: '调试', displayTitle: '调试登录', mention: `@[调试登录](${encodeSessionReferenceUri(toVirtual(SERVER_ID, 'session-candidate'))})`, sameWorkspace: true, createdAt: 1 },
  ], 'the mention URI carries the VIRTUAL id so the prompt restore can decode it again')
  relay.invokeValue = [{ sessionId: 'session-x', label: 'y', mention: '@[y](not-a-uri)' }]
  const second = await gateway.rpcBridge('sessionReferenceResolver/candidates', { args: { agentId: VIRTUAL_ID, query: '' } }, undefined, undefined)
  assert.deepEqual(second.value, [{ sessionId: toVirtual(SERVER_ID, 'session-x'), label: 'y', mention: '@[y](not-a-uri)' }])
  handle.uninstall()
})

test('prompt references restore virtual ids in text; a LOCAL reference refuses the call (T41a-fix)', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  const { handle } = install(gateway, relay)
  const enc = encodeSessionReferenceUri
  const text = `对照 @[另一个](${enc(toVirtual(SERVER_ID, 'session-b'))}) 与裸地址 ${enc(toVirtual(SERVER_ID, 'session-a'))}`
  const envelope = await gateway.rpcBridge('session/prompt', {
    args: { request: { requestId: 'r1', sessionId: VIRTUAL_ID, mode: 'queue', content: [{ type: 'text', text }, { type: 'image', mediaType: 'image/png', data: 'Zm9v' }] } },
  }, undefined, undefined)
  assert.equal(envelope.ok, true)
  assert.deepEqual(relay.invokes[0].args.request.content[0].text, `对照 @[另一个](${enc('session-b')}) 与裸地址 ${enc('session-a')}`, 'both address forms carry the ORIGINAL ids')
  assert.equal(relay.invokes[0].args.request.sessionId, LOCAL_ID, 'the registered-field restore still ran')

  // A reference to a LOCAL session refuses the whole call — the server does
  // not have it, and DSH would answer the address with whatever it found.
  const local = await gateway.rpcBridge('session/prompt', {
    args: { request: { requestId: 'r2', sessionId: VIRTUAL_ID, mode: 'queue', content: [{ type: 'text', text: `本地结论 ${enc('session-local-uuid')}` }] } },
  }, undefined, undefined)
  assert.deepEqual(local, { ok: false, error: { code: 'remote-unsupported', message: '引用的会话不在服务端上，无法转发', details: {} } })
  assert.equal(relay.invokes.length, 1, 'the refused prompt never traveled')

  const junk = `畸形 dsh-session:!!! 与伪地址 dsh-session:${Buffer.from('session-x', 'utf8').toString('base64url')}`
  await gateway.rpcBridge('session/prompt', {
    args: { request: { requestId: 'r3', sessionId: VIRTUAL_ID, mode: 'queue', content: [{ type: 'text', text: junk }] } },
  }, undefined, undefined)
  assert.deepEqual(relay.invokes[1].args.request.content[0].text, junk, 'malformed tokens travel for DSH to refuse')
  handle.uninstall()
})

test('subagents/prompt references restore the same way (T41a-fix)', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  const { handle } = install(gateway, relay)
  const enc = encodeSessionReferenceUri
  const envelope = await gateway.rpcBridge('subagents/prompt', {
    args: { request: { requestId: 'r1', parentSessionId: toVirtual(SERVER_ID, 'session-parent'), childSessionId: toVirtual(SERVER_ID, 'session-child'), mode: 'continuable', delivery: 'queue', content: [{ type: 'text', text: `引用 ${enc(toVirtual(SERVER_ID, 'session-parent'))}` }] } },
  }, undefined, undefined)
  assert.equal(envelope.ok, true)
  assert.deepEqual(relay.invokes[0].args.request.content[0].text, `引用 ${enc('session-parent')}`)
  assert.deepEqual(relay.invokes[0].args.request.parentSessionId, 'session-parent')
  assert.deepEqual(relay.invokes[0].args.request.childSessionId, 'session-child')
  handle.uninstall()
})

test('updateQueue edit content restores references like prompt text (T41a-fix2)', async () => {
  // The edit REPLACES a queued user message's content (RT updateQueue), so
  // its text is parsed at the next turn start exactly like prompt text —
  // the restore must cover it, not just the prompt routes.
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  const { handle } = install(gateway, relay)
  const enc = encodeSessionReferenceUri
  const envelope = await gateway.rpcBridge('session/updateQueue', {
    args: { request: { sessionId: VIRTUAL_ID, itemId: 'q1', action: { kind: 'edit', content: [{ type: 'text', text: `改后 ${enc(toVirtual(SERVER_ID, 'session-b'))}` }] } } },
  }, undefined, undefined)
  assert.equal(envelope.ok, true)
  assert.deepEqual(relay.invokes[0].args.request.action.content[0].text, `改后 ${enc('session-b')}`, 'the edit content carries the ORIGINAL id')
  assert.equal(relay.invokes[0].args.request.sessionId, LOCAL_ID, 'the registered-field restore still ran')

  const local = await gateway.rpcBridge('session/updateQueue', {
    args: { request: { sessionId: VIRTUAL_ID, itemId: 'q2', action: { kind: 'edit', content: [{ type: 'text', text: `本地结论 ${enc('session-local-uuid')}` }] } } },
  }, undefined, undefined)
  assert.equal(local.ok, false)
  assert.equal(local.error.code, 'remote-unsupported')
  assert.equal(relay.invokes.length, 1, 'the refused edit never traveled')
  handle.uninstall()
})

test('commands/execute strings restore /plan references; a local one refuses (T41a-fix2)', async () => {
  // /plan steers its raw input in as a fresh USER message (RT
  // dsh-plan-mode), so EVERY string of a commands/execute call is scanned —
  // not just the line field.
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  const { handle } = install(gateway, relay)
  const enc = encodeSessionReferenceUri
  const envelope = await gateway.rpcBridge('commands/execute', {
    args: { agentId: VIRTUAL_ID, line: `/plan ${enc(toVirtual(SERVER_ID, 'session-c'))}` },
  }, undefined, undefined)
  assert.equal(envelope.ok, true)
  assert.deepEqual(relay.invokes[0].args.line, `/plan ${enc('session-c')}`, 'the line carries the ORIGINAL id')
  assert.equal(relay.invokes[0].args.agentId, LOCAL_ID, 'the registered-field restore still ran')

  await gateway.rpcBridge('commands/execute', {
    args: { agentId: VIRTUAL_ID, line: '/plan ok', extra: { deep: [`看看 ${enc(toVirtual(SERVER_ID, 'session-d'))}`] } },
  }, undefined, undefined)
  assert.deepEqual(relay.invokes[1].args.extra.deep[0], `看看 ${enc('session-d')}`)

  const local = await gateway.rpcBridge('commands/execute', {
    args: { agentId: VIRTUAL_ID, line: `/plan ${enc('session-local-uuid')}` },
  }, undefined, undefined)
  assert.equal(local.ok, false)
  assert.equal(local.error.code, 'remote-unsupported')
  assert.equal(relay.invokes.length, 2, 'the refused command never traveled')
  handle.uninstall()
})

test('both ends share ONE codec and ONE scan rule module (T41a-fix2)', () => {
  const shared = require('../lib/session-reference.js')
  const server = require('../lib/relay-server.js')
  assert.equal(server.encodeSessionReferenceUri, shared.encodeSessionReferenceUri, 'the server surface IS the shared codec')
  assert.equal(server.decodeSessionReferenceUri, shared.decodeSessionReferenceUri)
  const enc = shared.encodeSessionReferenceUri
  const prompt = { request: { sessionId: 's', content: [{ type: 'text', text: `a ${enc('p1')}` }] } }
  assert.deepEqual(shared.collectReferenceTexts('session', 'prompt', prompt), [`a ${enc('p1')}`])
  assert.deepEqual(shared.collectReferenceTexts('subagents', 'prompt', prompt), [`a ${enc('p1')}`])
  const queue = { request: { sessionId: 's', action: { kind: 'edit', content: [{ type: 'text', text: `b ${enc('q1')}` }] } } }
  assert.deepEqual(shared.collectReferenceTexts('session', 'updateQueue', queue), [`b ${enc('q1')}`])
  const steer = { request: { sessionId: 's', action: { kind: 'steer', content: [{ type: 'text', text: `c ${enc('q2')}` }] } } }
  assert.deepEqual(shared.collectReferenceTexts('session', 'updateQueue', steer), [], 'steer carries no injectable content')
  const command = { agentId: 's', line: `/plan ${enc('c1')}`, extra: { deep: [`d ${enc('c2')}`] } }
  assert.deepEqual(shared.collectReferenceTexts('commands', 'execute', command), ['s', `/plan ${enc('c1')}`, `d ${enc('c2')}`], 'every string, recursively — field names play no role')
  assert.deepEqual(shared.collectReferenceTexts('session', 'rename', { request: { sessionId: 's', title: `${enc('x')}` } }), [], 'other methods contribute nothing')
  for (const [file, expectedImport] of [
    ['src/intercept.ts', "from './session-reference.js'"],
    ['src/relay-server.ts', "from './session-reference.js'"],
    ['src/relay/invoke-route.ts', "from '../session-reference.js'"],
  ]) {
    const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8')
    assert.ok(source.includes(expectedImport), `${file} must import the shared codec/rule`)
    assert.ok(!/const SESSION_REFERENCE_URI|function decodeSessionReferenceUri/.test(source), `${file} must not re-define the codec`)
  }
  const relayDir = path.join(__dirname, '..', 'src', 'relay')
  for (const entry of fs.readdirSync(relayDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.ts')) continue
    const source = fs.readFileSync(path.join(relayDir, entry.name), 'utf8')
    assert.ok(
      !/const SESSION_REFERENCE_URI|function decodeSessionReferenceUri/.test(source),
      `src/relay/${entry.name} must not re-define the codec`,
    )
  }
})

test('the shared codec round-trips the host shapes (T41a-fix)', () => {
  // Both ends decode byte-identically by construction now (one module); what
  // still needs pinning is the WIRE shape against the host encoder.
  for (const id of ['session-a', toVirtual(SERVER_ID, 'session-b'), '含中文与~/字符', '"quoted"']) {
    const uri = encodeSessionReferenceUri(id)
    assert.ok(uri.startsWith('dsh-session:'))
    assert.equal(decodeSessionReferenceUri(uri), id)
  }
  assert.equal(decodeSessionReferenceUri('dsh-session:not-base64url!'), undefined)
  assert.equal(encodeSessionReferenceUri('a'), 'dsh-session:ImEi', 'base64url of the JSON-QUOTED id, matching the host encoder')
})

test('P55-2: resolveRemoteFileScope answers the just-opened remote follow at once, before any browser report', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  relay.streamFrames = [
    { type: 'snapshot', header: { version: 4, id: LOCAL_ID, cwd: '/srv/work' }, cursor: 0, records: [] },
  ]
  // Default install: no getCurrentSession injected — permanently `unavailable`,
  // so EVERY answer below comes from the follow tracking alone.
  const { handle } = install(gateway, relay)
  assert.equal(handle.resolveRemoteFileScope('/srv/work/chart.png'), undefined, 'nothing is known before the first follow opens')

  // Opening the stream settles the answer SYNCHRONOUSLY — the wrapper marks
  // the followed session before it returns, so the first <img> of the page
  // (which races the 1s current-session report) cannot fall to the local 404.
  const iterable = gateway.wireTap('session/follow', { args: { request: { address: { kind: 'session', sessionId: VIRTUAL_ID } } } }, undefined, undefined, undefined, { signal: undefined })
  assert.deepEqual(
    handle.resolveRemoteFileScope('/tmp/some-unrelated/render.png'),
    { serverId: SERVER_ID, sessionId: LOCAL_ID },
    'a path no known cwd claims falls back to the just-opened remote session (step C)',
  )

  // The snapshot frame's header.cwd feeds the precise match: a path under the
  // session's cwd resolves to THAT session even while nothing else knows it.
  await drained(iterable)
  assert.deepEqual(
    handle.resolveRemoteFileScope('/srv/work/sub/dir/notes.md'),
    { serverId: SERVER_ID, sessionId: LOCAL_ID },
    'a subpath of the snapshot cwd matches the session (step B)',
  )
  assert.deepEqual(
    handle.resolveRemoteFileScope('relative.png'),
    { serverId: SERVER_ID, sessionId: LOCAL_ID },
    'no cwd claim anywhere still falls back to the active remote session (step C)',
  )
  handle.uninstall()
})

test('P55-2: resolveRemoteFileScope matches session/list cwds precisely (POSIX and Windows, drive-letter case)', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  relay.invokeValues['session/list'] = {
    items: [
      { sessionId: 'session-posix', cwd: '/Volumes/Data/work' },
      { sessionId: 'session-win', cwd: 'C:\\Users\\dev\\proj' },
    ],
  }
  const { handle } = install(gateway, relay)
  // The merged list pull records each remote row's cwd under its ORIGINAL id.
  await gateway.rpcBridge('session/list', { args: {} }, undefined, undefined)

  assert.deepEqual(
    handle.resolveRemoteFileScope('/Volumes/Data/work/out/chart.png'),
    { serverId: SERVER_ID, sessionId: 'session-posix' },
    'a POSIX subpath matches the session whose cwd roots it',
  )
  assert.equal(
    handle.resolveRemoteFileScope('/Volumes/Data/other/chart.png'),
    undefined,
    'a sibling directory of a known cwd is not a match',
  )
  assert.deepEqual(
    handle.resolveRemoteFileScope('C:\\Users\\dev\\proj\\build\\out.png'),
    { serverId: SERVER_ID, sessionId: 'session-win' },
    'a Windows backslash path matches its session',
  )
  assert.deepEqual(
    handle.resolveRemoteFileScope('c:/users/dev/proj/readme.md'),
    { serverId: SERVER_ID, sessionId: 'session-win' },
    'the drive letter compares case-insensitively and forward slashes normalize',
  )
  assert.equal(
    handle.resolveRemoteFileScope('C:\\Users\\dev\\project\\x.png'),
    undefined,
    'a directory merely prefixed by the cwd string is not a match',
  )
  handle.uninstall()
})

test('P55-2: after switching to a local follow, paths off every remote cwd answer undefined; known cwds still match', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  relay.streamFrames = [
    { type: 'snapshot', header: { version: 4, id: LOCAL_ID, cwd: '/srv/work' }, cursor: 0, records: [] },
  ]
  const { handle } = install(gateway, relay)
  const remoteFollow = gateway.wireTap('session/follow', { args: { request: { address: { kind: 'session', sessionId: VIRTUAL_ID } } } }, undefined, undefined, undefined, { signal: undefined })
  await drained(remoteFollow)
  assert.deepEqual(handle.resolveRemoteFileScope('/srv/work/a.png'), { serverId: SERVER_ID, sessionId: LOCAL_ID })

  // The user navigates to a LOCAL session: the follow carries a non-virtual
  // session address, so the wrapper marks the switch at once.
  const localFollow = gateway.wireTap('session/follow', { args: { request: { address: { kind: 'session', sessionId: 'session-local-1' } } } }, undefined, undefined, undefined, { signal: undefined })
  await drained(localFollow)
  assert.equal(
    handle.resolveRemoteFileScope('/tmp/elsewhere/x.png'),
    undefined,
    'the active remote is gone; a path no cwd claims stays local',
  )
  assert.deepEqual(
    handle.resolveRemoteFileScope('/srv/work/a.png'),
    { serverId: SERVER_ID, sessionId: LOCAL_ID },
    'a precise cwd match still forwards to the remote session that owns the file',
  )
  handle.uninstall()
})

test('P55-2: the reported current session drives the fallback until a local follow contradicts it', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  let current = { kind: 'open', sessionId: VIRTUAL_ID }
  const { handle } = install(gateway, relay, { getCurrentSession: () => current })
  assert.deepEqual(
    handle.resolveRemoteFileScope('/anything/x.png'),
    { serverId: SERVER_ID, sessionId: LOCAL_ID },
    'step A reads the browser-reported virtual session first',
  )

  // A local follow in THIS process is the newer fact — the report (which may
  // lag a reload by up to the report interval) must not override it.
  const localFollow = gateway.wireTap('session/follow', { args: { request: { address: { kind: 'session', sessionId: 'session-local-1' } } } }, undefined, undefined, undefined, { signal: undefined })
  await drained(localFollow)
  assert.equal(handle.resolveRemoteFileScope('/anything/x.png'), undefined, 'the local follow wins over a stale virtual report')

  // And the browser catching up clears the contradiction again.
  current = { kind: 'open', sessionId: 'session-local-1' }
  assert.equal(handle.resolveRemoteFileScope('/anything/x.png'), undefined, 'a local current session never forwards')
  handle.uninstall()
})

test('API-1: virtualizeProjectionValues rewrites subagentCatalog and agentTeam across follow, projections, list, and control', async () => {
  const { createControlMerger, mergeSessionList } = require('../lib/merge-streams.js')
  const { virtualizeProjectionValues } = require('../lib/intercept.js')
  const subagentCatalog = [{ id: 'sub-1', mode: 'continuable' }, { id: 'sub-2', mode: 'one-shot' }]
  const agentTeam = { teamId: 't1', tasks: [{ id: 'task-1', ownerId: 'agent-a' }, { id: 'task-2', ownerId: '' }] }
  const modelSelection = { next: { provider: 'deepseek', model: 'chat' }, lastUsed: null }

  const rawValues = { modelSelection, subagentCatalog, agentTeam, untypedFlag: true }
  const direct = virtualizeProjectionValues(rawValues, SERVER_ID)
  assert.deepEqual(direct.subagentCatalog, [
    { id: toVirtual(SERVER_ID, 'sub-1'), mode: 'continuable' },
    { id: toVirtual(SERVER_ID, 'sub-2'), mode: 'one-shot' },
  ])
  assert.deepEqual(direct.agentTeam, {
    teamId: 't1',
    tasks: [
      { id: 'task-1', ownerId: toVirtual(SERVER_ID, 'agent-a') },
      { id: 'task-2', ownerId: '' },
    ],
  })
  assert.deepEqual(direct.modelSelection, { next: { provider: toVirtual(SERVER_ID, 'deepseek'), model: 'chat' }, lastUsed: null })
  assert.equal(direct.untypedFlag, true)

  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  relay.streamFrames = [
    { type: 'snapshot', header: { version: 4, id: LOCAL_ID, cwd: '/tmp' }, cursor: 1, records: [], projections: { values: rawValues } },
  ]
  const { handle } = install(gateway, relay)
  const followFrames = await drained(
    gateway.wireTap('session/follow', { args: { request: { address: { kind: 'session', sessionId: VIRTUAL_ID } } } }, undefined, undefined, undefined, { signal: undefined }),
  )
  assert.deepEqual(followFrames[0].projections.values, direct)

  relay.invokeValue = { asOfSeq: 5, values: rawValues }
  const projRes = await gateway.rpcBridge('session/projections', { args: { request: { sessionId: VIRTUAL_ID } } }, undefined, undefined)
  assert.equal(projRes.ok, true)
  assert.deepEqual(projRes.value.values, direct)
  handle.uninstall()

  const mergedList = mergeSessionList(
    { items: [] },
    { items: [{ sessionId: 's1', projections: { asOfSeq: 2, values: rawValues }, projectionValues: rawValues }] },
    SERVER_ID,
  )
  assert.deepEqual(mergedList.items[0].projections.values, direct)
  assert.deepEqual(mergedList.items[0].projectionValues, direct)

  const merger = createControlMerger({ serverId: SERVER_ID, serverName: 'srv' })
  merger.onLocal({ type: 'baseline', value: { projections: {} } })
  const baseOut = merger.onRemote({
    type: 'baseline',
    value: { projections: { s1: { asOfSeq: 3, values: rawValues } } },
  })
  const baseMap = Object.fromEntries(baseOut.map((f) => [f.key, f.value]))
  assert.deepEqual(baseMap.subagentCatalog, direct.subagentCatalog)
  assert.deepEqual(baseMap.agentTeam, direct.agentTeam)

  const legacyOut = merger.onRemote({ type: 'projection', sessionId: 's1', seq: 4, key: 'subagentCatalog', value: subagentCatalog })
  assert.deepEqual(legacyOut[0].value, direct.subagentCatalog)

  const batchedOut = merger.onRemote({ type: 'projection', sessionId: 's1', seq: 5, changes: [{ key: 'agentTeam', val: agentTeam }] })
  assert.deepEqual(batchedOut[0].value, direct.agentTeam)
  assert.deepEqual(batchedOut[0].changes[0].val, direct.agentTeam)
})

test('API-2: rewriteRemoteEventFrame virtualizes all 5 session-scoped emits and drops malformed or global emits', () => {
  const { rewriteRemoteEventFrame, SESSION_STREAM_HOLD_ENDPOINTS } = require('../lib/intercept.js')
  assert.deepEqual(
    rewriteRemoteEventFrame({ type: 'emit', event: 'api-session/status', args: ['s1', true] }, SERVER_ID),
    { type: 'emit', event: 'api-session/status', args: [toVirtual(SERVER_ID, 's1'), true] },
  )
  assert.deepEqual(
    rewriteRemoteEventFrame({ type: 'emit', event: 'api-session/activity', args: ['s1', 123456] }, SERVER_ID),
    { type: 'emit', event: 'api-session/activity', args: [toVirtual(SERVER_ID, 's1'), 123456] },
  )
  assert.deepEqual(
    rewriteRemoteEventFrame({ type: 'emit', event: 'api-session/error', args: ['s1', 'boom'] }, SERVER_ID),
    { type: 'emit', event: 'api-session/error', args: [toVirtual(SERVER_ID, 's1'), 'boom'] },
  )
  assert.deepEqual(
    rewriteRemoteEventFrame({ type: 'emit', event: 'agent-preset/selected', args: ['s1', 'standard'] }, SERVER_ID),
    { type: 'emit', event: 'agent-preset/selected', args: [toVirtual(SERVER_ID, 's1'), toVirtual(SERVER_ID, 'standard')] },
  )
  assert.deepEqual(
    rewriteRemoteEventFrame({ type: 'emit', event: 'goal/activation-changed', args: [{ sessionId: 's1' }] }, SERVER_ID),
    { type: 'emit', event: 'goal/activation-changed', args: [{ sessionId: toVirtual(SERVER_ID, 's1') }] },
  )
  assert.deepEqual(
    rewriteRemoteEventFrame({ type: 'emit', event: 'goal/activation-changed', args: [{ sessionId: 's1', goal: { title: 'g' } }] }, SERVER_ID),
    { type: 'emit', event: 'goal/activation-changed', args: [{ sessionId: toVirtual(SERVER_ID, 's1'), goal: { title: 'g' } }] },
  )
  for (const bad of [
    { type: 'emit', event: 'api-session/activity', args: ['s1', Number.NaN] },
    { type: 'emit', event: 'api-session/error', args: ['s1', { message: 'obj' }] },
    { type: 'emit', event: 'agent-preset/selected', args: ['s1', ''] },
    { type: 'emit', event: 'goal/activation-changed', args: [{ sessionId: 's1', extra: 1 }] },
    { type: 'emit', event: 'api-session/added', args: [{ sessionId: 's1' }] },
    { type: 'emit', event: 'api-session/status', args: ['s1', true], extra: 1 },
  ]) {
    assert.equal(rewriteRemoteEventFrame(bad, SERVER_ID), null, JSON.stringify(bad))
  }
  assert.equal(SESSION_STREAM_HOLD_ENDPOINTS?.has('toolResults/watch') ?? false, false)
  assert.equal(SESSION_STREAM_HOLD_ENDPOINTS?.has('userQuestions/attachWait') ?? false, false)
})

test('rewriteRemoteEventFrame accepts zero-arg llm/adapters-updated and rejects non-empty args, extra keys, and raw source events', () => {
  const input = { type: 'emit', event: 'llm/adapters-updated', args: [] }
  const rewritten = rewriteRemoteEventFrame(input, SERVER_ID)
  assert.deepEqual(rewritten, { type: 'emit', event: 'llm/adapters-updated', args: [] })
  assert.notEqual(rewritten, input)
  for (const bad of [
    { type: 'emit', event: 'llm/adapters-updated', args: ['payload'] },
    { type: 'emit', event: 'llm/adapters-updated', args: [{}] },
    { type: 'emit', event: 'llm/adapters-updated', args: [], extra: 1 },
    { type: 'emit', event: 'llm/adapters-updated', args: null },
    { type: 'emit', event: 'settings/document-updated', args: [] },
    { type: 'emit', event: 'llm/models-updated', args: [] },
    { type: 'emit', event: 'credentials/record-updated', args: [] },
    { type: 'emit', event: 'credentials/reference-updated', args: [] },
  ]) {
    assert.equal(rewriteRemoteEventFrame(bad, SERVER_ID), null, JSON.stringify(bad))
  }
})

test('API-4: 31 forgePanel session-scoped endpoints classify read vs write and forgePanel/follow stays outside SESSION_STREAM_HOLD_ENDPOINTS', async () => {
  assert.equal(SESSION_STREAM_HOLD_ENDPOINTS.has('forgePanel/follow'), false)
  assert.equal(isRemoteWrite('forgePanel/follow'), false)
  for (const m of [
    'forgePanel/branches',
    'forgePanel/diffBases',
    'forgePanel/localCommits',
    'forgePanel/localDiff',
    'forgePanel/localText',
    'forgePanel/changeRequestChecks',
    'forgePanel/changeRequestCommits',
    'forgePanel/changeRequestDiff',
    'forgePanel/changeRequestReview',
    'forgePanel/changeRequestText',
    'forgePanel/changeRequestViewed',
    'forgePanel/reviewerCandidates',
    'forgePanel/worktreeCleanup',
  ]) {
    assert.equal(isRemoteWrite(m), false, m)
  }
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  const { handle } = install(gateway, relay)
  relay.transition('offline')
  for (const m of [
    'forgePanel/requestWorktree',
    'forgePanel/cancelWorktree',
    'forgePanel/continueInProject',
    'forgePanel/restoreWorktree',
    'forgePanel/retryWorktree',
    'forgePanel/stopCreation',
    'forgePanel/refresh',
    'forgePanel/track',
    'forgePanel/dismiss',
    'forgePanel/setFileViewed',
    'forgePanel/changeRequestReviewWrite',
    'forgePanel/submitReview',
    'forgePanel/requestReviews',
    'forgePanel/rerunChecks',
    'forgePanel/markReady',
    'forgePanel/updateBranch',
    'forgePanel/merge',
  ]) {
    assert.equal(isRemoteWrite(m), true, m)
    const res = await gateway.rpcBridge(m, { args: { sessionId: VIRTUAL_ID } }, undefined, undefined)
    assert.equal(res.ok, false, m)
    assert.equal(res.error.code, 'remote-offline', m)
  }
  assert.equal(relay.invokes.length, 0)
  handle.uninstall()
})

test('API-6: workspace/insertSessionBefore rejects mixed local/remote ids and virtualizes WorkspaceValue result', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  const wsVirtual = toVirtual(SERVER_ID, 'w-1')
  const beforeVirtual = toVirtual(SERVER_ID, 's-before')
  relay.invokeValue = {
    workspace: {
      workspaceId: 'w-1',
      title: '工作区',
      path: '/srv/w-1',
      sessionIds: ['s-1', 's-before'],
    },
  }
  const { handle } = install(gateway, relay)

  const mixed = await gateway.rpcBridge(
    'workspace/insertSessionBefore',
    { args: { request: { workspaceId: wsVirtual, sessionId: 'local-session', beforeSessionId: beforeVirtual } } },
    undefined,
    undefined,
  )
  assert.equal(mixed.ok, false)
  assert.equal(mixed.error.code, 'remote-mismatch')
  assert.equal(relay.invokes.length, 0)
  assert.equal(gateway.rpcCalls.length, 0)

  const ok = await gateway.rpcBridge(
    'workspace/insertSessionBefore',
    { args: { request: { workspaceId: wsVirtual, sessionId: VIRTUAL_ID, beforeSessionId: beforeVirtual } } },
    undefined,
    undefined,
  )
  assert.equal(ok.ok, true)
  assert.deepEqual(relay.invokes[0].args, {
    request: { workspaceId: 'w-1', sessionId: LOCAL_ID, beforeSessionId: 's-before' },
  })
  assert.equal(ok.value.workspace.workspaceId, wsVirtual)
  assert.equal(ok.value.workspace.title, '测试服务器 · 工作区')
  assert.deepEqual(ok.value.workspace.sessionIds, [toVirtual(SERVER_ID, 's-1'), beforeVirtual])
  handle.uninstall()
})

test('API-6: session/search & agentPresets/* merge across local and remote, protect local settings, and validate select/create', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  const { handle } = install(gateway, relay)

  const settingsRes = await gateway.rpcBridge(
    'settings/update',
    { args: { key: 'agent-preset-registry', patch: { selectedDefault: toVirtual(SERVER_ID, 'ptc') } } },
    undefined,
    undefined,
  )
  assert.equal(settingsRes.ok, false)
  assert.equal(settingsRes.error.code, 'remote-unsupported')
  assert.equal(gateway.rpcCalls.length, 0)

  const localPlusRemotePreset = await gateway.rpcBridge(
    'agentPresets/select',
    { args: { agentId: 'local-session', agentPreset: toVirtual(SERVER_ID, 'ptc') } },
    undefined,
    undefined,
  )
  assert.equal(localPlusRemotePreset.ok, false)
  assert.equal(localPlusRemotePreset.error.code, 'remote-unsupported')

  const remotePlusLocalPreset = await gateway.rpcBridge(
    'agentPresets/select',
    { args: { agentId: VIRTUAL_ID, agentPreset: 'standard' } },
    undefined,
    undefined,
  )
  assert.equal(remotePlusLocalPreset.ok, false)
  assert.equal(remotePlusLocalPreset.error.code, 'remote-unsupported')
  assert.ok(remotePlusLocalPreset.error.message.includes('测试服务器'))

  const crossServerSelect = await gateway.rpcBridge(
    'agentPresets/select',
    { args: { agentId: VIRTUAL_ID, agentPreset: toVirtual('ffffffff', 'ptc') } },
    undefined,
    undefined,
  )
  assert.equal(crossServerSelect.ok, false)
  assert.equal(crossServerSelect.error.code, 'remote-mismatch')

  relay.invokeValue = 'ptc'
  const sameServerSelect = await gateway.rpcBridge(
    'agentPresets/select',
    { args: { agentId: VIRTUAL_ID, agentPreset: toVirtual(SERVER_ID, 'ptc') } },
    undefined,
    undefined,
  )
  assert.deepEqual(sameServerSelect, { ok: true, value: toVirtual(SERVER_ID, 'ptc') })

  const createLocalWithRemotePreset = await gateway.rpcBridge(
    'session/create',
    { args: { request: { workspaceId: 'local-ws', agentPreset: toVirtual(SERVER_ID, 'cordis') } } },
    undefined,
    undefined,
  )
  assert.equal(createLocalWithRemotePreset.ok, false)
  assert.equal(createLocalWithRemotePreset.error.code, 'remote-unsupported')

  relay.invokeValue = { sessionId: 's-new', agentPreset: 'cordis' }
  const createRemoteWithRemotePreset = await gateway.rpcBridge(
    'session/create',
    { args: { request: { workspaceId: toVirtual(SERVER_ID, 'w-1'), agentPreset: toVirtual(SERVER_ID, 'cordis') } } },
    undefined,
    undefined,
  )
  assert.equal(createRemoteWithRemotePreset.ok, true)
  assert.deepEqual(createRemoteWithRemotePreset.value, {
    sessionId: toVirtual(SERVER_ID, 's-new'),
    agentPreset: toVirtual(SERVER_ID, 'cordis'),
  })

  relay.invokeValue = { agentPreset: 'minimal', content: '# Minimal prompt' }
  const readRes = await gateway.rpcBridge(
    'agentPresets/read',
    { args: { agentPreset: toVirtual(SERVER_ID, 'minimal') } },
    undefined,
    undefined,
  )
  assert.deepEqual(readRes, {
    ok: true,
    value: {
      agentPreset: toVirtual(SERVER_ID, 'minimal'),
      content: '# Minimal prompt',
      name: '[测试服务器] 极简模式',
    },
  })

  gateway.spec.rpc = {
    'agentPresets/list': {
      ok: true,
      value: {
        presets: [{ id: 'standard', isDefault: true }],
        unavailable: { minimal: { id: 'minimal', name: '本地极简' } },
      },
    },
    'session/search': { ok: true, value: { items: [{ sessionId: 'l-1', title: 'Local' }], hasMore: false } },
  }
  relay.invokeValue = {
    presets: [{ id: 'ptc', isDefault: true }, { id: 'custom', name: '代码审查', isDefault: false }],
    unavailable: { standard: { id: 'standard' } },
  }
  const listRes = await gateway.rpcBridge('agentPresets/list', { args: {} }, undefined, undefined)
  assert.deepEqual(listRes, {
    ok: true,
    value: {
      presets: [
        { id: 'standard', isDefault: true },
        { id: toVirtual(SERVER_ID, 'ptc'), name: '[测试服务器] 智能体模式', isDefault: false },
        { id: toVirtual(SERVER_ID, 'custom'), name: '[测试服务器] 代码审查', isDefault: false },
      ],
      unavailable: {
        minimal: { id: 'minimal', name: '本地极简' },
        [toVirtual(SERVER_ID, 'standard')]: { id: toVirtual(SERVER_ID, 'standard'), name: '[测试服务器] 传统模式' },
      },
    },
  })

  relay.invokeValue = { items: [{ sessionId: 's-hit', title: 'Remote' }], hasMore: true }
  const searchRes = await gateway.rpcBridge('session/search', { args: { request: { query: 'test' } } }, undefined, undefined)
  assert.deepEqual(searchRes, {
    ok: true,
    value: {
      items: [
        { sessionId: 'l-1', title: 'Local' },
        { sessionId: toVirtual(SERVER_ID, 's-hit'), title: 'Remote' },
      ],
      hasMore: true,
    },
  })
  handle.uninstall()
})

test('D23-5: sessionStatus/mark restores virtual sessionId and sessionStatus/follow merges across pool servers', async () => {
  assert.deepEqual(CLIENT_METHOD_FIELDS['sessionStatus/mark'], ['sessionId'])
  assert.deepEqual(CLIENT_METHOD_FIELDS['sessionStatus/follow'], [])
  assert.equal(isRemoteWrite('sessionStatus/mark'), true)
  assert.equal(REMOTE_READ_METHODS.has('sessionStatus/follow'), true)

  const gateway = new FakeTypertGateway()
  const localGate = createGate()
  const origOpen = gateway.openWireStream.bind(gateway)
  gateway.openWireStream = (endpoint, ...rest) =>
    endpoint === 'sessionStatus/follow' ? localGate.iterable : origOpen(endpoint, ...rest)
  const relay1 = createControllableRelay({
    handshakeInfo: { relayProtocol: 1, serverId: '11111111', serverName: 'S1', dshVersion: '0.0.0', fingerprints: {} },
  })
  const relay2 = createControllableRelay({
    handshakeInfo: { relayProtocol: 1, serverId: '22222222', serverName: 'S2', dshVersion: '0.0.0', fingerprints: {} },
  })
  const poolEntries = [
    { id: 'e1', serverId: '11111111', serverName: 'S1', displayName: 'S1', client: relay1 },
    { id: 'e2', serverId: '22222222', serverName: 'S2', displayName: 'S2', client: relay2 },
  ]
  const pool = {
    entries: () => poolEntries,
    getByServerId: (sid) => poolEntries.find((e) => e.serverId === sid),
  }
  const handle = installIntercept({
    raw: gateway,
    pool,
    getServerId: () => undefined,
    log: () => {},
  })

  const markOk = await gateway.rpcBridge(
    'sessionStatus/mark',
    { args: { sessionId: toVirtual('11111111', 's-1'), action: { type: 'unread' } } },
    undefined,
    undefined,
  )
  assert.equal(markOk.ok, true)
  const markInvokes = relay1.invokes.filter((c) => c.namespace === 'sessionStatus')
  assert.equal(markInvokes.length, 1)
  assert.deepEqual(
    { namespace: markInvokes[0].namespace, method: markInvokes[0].method, args: markInvokes[0].args },
    { namespace: 'sessionStatus', method: 'mark', args: { sessionId: 's-1', action: { type: 'unread' } } },
  )

  relay1.transition('offline')
  const markOffline = await gateway.rpcBridge(
    'sessionStatus/mark',
    { args: { sessionId: toVirtual('11111111', 's-1'), action: { type: 'read', throughTurn: 1 } } },
    undefined,
    undefined,
  )
  assert.equal(markOffline.ok, false)
  assert.equal(markOffline.error.code, 'remote-offline')
  relay1.transition('online')

  const controller = new AbortController()
  const stream = await gateway.wireTap('sessionStatus/follow', { args: {} }, undefined, gateway.operatorPeer(), controller.signal, { signal: controller.signal })
  const iter = stream[Symbol.asyncIterator]()
  const nextFrame = () => iter.next().then((r) => r.value)

  const lRec = { sessionId: 'local-1', completedTurn: 1, failed: false, readTurn: 0, manualUnread: false }
  const r1Rec = { sessionId: 's-1', completedTurn: 2, failed: false, readTurn: 1, manualUnread: false }
  const r2Rec = { sessionId: 's-2', completedTurn: 3, failed: true, readTurn: 0, manualUnread: true }

  localGate.push({ type: 'baseline', items: [lRec] })
  assert.deepEqual(await nextFrame(), { type: 'baseline', items: [lRec] })

  await waitUntil(() => relay1.streams.length === 1 && relay2.streams.length === 1)
  relay1.streams[0].gate.push({ type: 'baseline', items: [r1Rec] })
  assert.deepEqual(await nextFrame(), { type: 'changed', state: { ...r1Rec, sessionId: toVirtual('11111111', 's-1') } })

  relay2.streams[0].gate.push({ type: 'baseline', items: [r2Rec] })
  assert.deepEqual(await nextFrame(), { type: 'changed', state: { ...r2Rec, sessionId: toVirtual('22222222', 's-2') } })

  relay1.transition('unpaired')
  assert.deepEqual(await nextFrame(), {
    type: 'baseline',
    items: [lRec, { ...r2Rec, sessionId: toVirtual('22222222', 's-2') }],
  })

  controller.abort()
  localGate.finish()
  handle.uninstall()
})

test('D23-6: forgePanel/{worktreeBases,revisit,reviewStage,changesLens} classify read/write, restore sessionId, and keep changesLens unheld', async () => {
  assert.equal(SESSION_STREAM_HOLD_ENDPOINTS.has('forgePanel/changesLens'), false)
  assert.equal(isRemoteWrite('forgePanel/worktreeBases'), false)
  assert.equal(isRemoteWrite('forgePanel/revisit'), false)
  assert.equal(isRemoteWrite('forgePanel/changesLens'), false)
  assert.equal(isRemoteWrite('forgePanel/reviewStage'), true)

  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  const { handle } = install(gateway, relay)

  relay.invokeValue = { bases: ['main'] }
  const basesRes = await gateway.rpcBridge('forgePanel/worktreeBases', { args: { sessionId: VIRTUAL_ID, query: '' } }, undefined, undefined)
  assert.equal(basesRes.ok, true)
  assert.deepEqual(relay.invokes.at(-1).args, { sessionId: LOCAL_ID, query: '' })

  const revisitRes = await gateway.rpcBridge('forgePanel/revisit', { args: { sessionId: VIRTUAL_ID } }, undefined, undefined)
  assert.equal(revisitRes.ok, true)
  assert.deepEqual(relay.invokes.at(-1).args, { sessionId: LOCAL_ID })

  const stageRes = await gateway.rpcBridge('forgePanel/reviewStage', { args: { sessionId: VIRTUAL_ID, url: 'https://git/pr/1' } }, undefined, undefined)
  assert.equal(stageRes.ok, true)
  assert.deepEqual(relay.invokes.at(-1).args, { sessionId: LOCAL_ID, url: 'https://git/pr/1' })

  const countBeforeOffline = relay.invokes.length
  relay.transition('offline')
  const stageOffline = await gateway.rpcBridge('forgePanel/reviewStage', { args: { sessionId: VIRTUAL_ID, url: 'https://git/pr/1' } }, undefined, undefined)
  assert.equal(stageOffline.ok, false)
  assert.equal(stageOffline.error.code, 'remote-offline')
  assert.equal(stageOffline.error.message, '服务端离线，远程会话暂时只读')
  assert.equal(relay.invokes.length, countBeforeOffline)

  const revisitOffline = await gateway.rpcBridge('forgePanel/revisit', { args: { sessionId: VIRTUAL_ID } }, undefined, undefined)
  assert.equal(revisitOffline.ok, true)
  assert.equal(relay.invokes.length, countBeforeOffline + 1)

  handle.uninstall()
})

test('PR78-1: non-owner peers (e.g. LiveShare viewers) bypass Zen Remote dispatch/open on wrapped RPCs and streams', async () => {
  const gateway = new FakeTypertGateway()
  const localDispatches = []
  const localStreams = []
  const origDispatch = gateway.dispatchRpc.bind(gateway)
  const origOpen = gateway.openWireStream.bind(gateway)
  gateway.dispatchRpc = (endpoint, payload, signal, peer) => {
    localDispatches.push({ endpoint, payload, peer })
    return origDispatch(endpoint, payload, signal, peer)
  }
  gateway.openWireStream = (endpoint, payload, uplink, peer, signal, control) => {
    localStreams.push({ endpoint, payload, peer })
    return origOpen(endpoint, payload, uplink, peer, signal, control)
  }
  const relay = createControllableRelay({
    handshakeInfo: { relayProtocol: 1, serverId: '11111111', serverName: 'S1', dshVersion: '0.0.0', fingerprints: {} },
  })
  const poolEntries = [
    { id: 'e1', serverId: '11111111', serverName: 'S1', displayName: 'S1', client: relay },
  ]
  const pool = {
    entries: () => poolEntries,
    getByServerId: (sid) => poolEntries.find((e) => e.serverId === sid),
  }
  const handle = installIntercept({
    raw: gateway,
    pool,
    getServerId: () => undefined,
    log: () => {},
  })

  const viewerPeer = { principal: { kind: 'live-share', id: 'viewer-1' } }
  const ownerPeer = gateway.operatorPeer()
  const invokesBefore = relay.invokes.length
  const streamsBefore = relay.streams.length

  await gateway.rpcBridge(
    'sessionStatus/mark',
    { args: { sessionId: toVirtual('11111111', 's-1'), action: { type: 'unread' } } },
    undefined,
    viewerPeer,
  )
  assert.equal(localDispatches.length, 1)
  assert.equal(localDispatches[0].peer, viewerPeer)
  assert.equal(relay.invokes.length, invokesBefore)

  const viewerController = new AbortController()
  await gateway.wireTap(
    'sessionStatus/follow',
    { args: {} },
    undefined,
    viewerPeer,
    viewerController.signal,
    { signal: viewerController.signal },
  )
  assert.equal(localStreams.length, 1)
  assert.equal(localStreams[0].peer, viewerPeer)
  assert.equal(relay.streams.length, streamsBefore)

  const ownerMark = await gateway.rpcBridge(
    'sessionStatus/mark',
    { args: { sessionId: toVirtual('11111111', 's-1'), action: { type: 'unread' } } },
    undefined,
    ownerPeer,
  )
  assert.equal(ownerMark.ok, true)
  assert.equal(relay.invokes.length, invokesBefore + 1)
  assert.equal(relay.invokes[relay.invokes.length - 1].namespace, 'sessionStatus')

  handle.uninstall()
})

test('PR78-3: mergedMultiSnapshotStream reattaches when a re-paired RelayClient replaces the instance for the same serverId', async () => {
  const gateway = new FakeTypertGateway()
  const localGate = createGate()
  const origOpen = gateway.openWireStream.bind(gateway)
  gateway.openWireStream = (endpoint, ...rest) =>
    endpoint === 'sessionStatus/follow' ? localGate.iterable : origOpen(endpoint, ...rest)

  const relayOld = createControllableRelay({
    handshakeInfo: { relayProtocol: 1, serverId: '11111111', serverName: 'S1-old', dshVersion: '0.0.0', fingerprints: {} },
  })
  const relayNew = createControllableRelay({
    handshakeInfo: { relayProtocol: 1, serverId: '11111111', serverName: 'S1-new', dshVersion: '0.0.0', fingerprints: {} },
  })
  const poolEntries = [
    { id: 'e1', serverId: '11111111', serverName: 'S1-old', displayName: 'S1-old', client: relayOld },
  ]
  const pool = {
    entries: () => poolEntries,
    getByServerId: (sid) => poolEntries.find((e) => e.serverId === sid),
  }
  const handle = installIntercept({
    raw: gateway,
    pool,
    getServerId: () => undefined,
    log: () => {},
  })

  const controller = new AbortController()
  const stream = await gateway.wireTap('sessionStatus/follow', { args: {} }, undefined, gateway.operatorPeer(), controller.signal, { signal: controller.signal })
  const iter = stream[Symbol.asyncIterator]()
  const nextFrame = () => iter.next().then((r) => r.value)

  localGate.push({ type: 'baseline', items: [] })
  assert.deepEqual(await nextFrame(), { type: 'baseline', items: [] })

  await waitUntil(() => relayOld.streams.length === 1)
  const rOldRec = { sessionId: 's-1', completedTurn: 1, failed: false, readTurn: 0, manualUnread: false }
  relayOld.streams[0].gate.push({ type: 'baseline', items: [rOldRec] })
  assert.deepEqual(await nextFrame(), { type: 'changed', state: { ...rOldRec, sessionId: toVirtual('11111111', 's-1') } })

  poolEntries[0] = { id: 'e2', serverId: '11111111', serverName: 'S1-new', displayName: 'S1-new', client: relayNew }
  handle.notePoolEvent()

  await waitUntil(() => relayNew.streams.length === 1)
  assert.equal(relayOld.streams[0].aborted, true)
  const resetBaseline = await nextFrame()
  assert.deepEqual(resetBaseline, { type: 'baseline', items: [] })

  const rNewRec = { sessionId: 's-1', completedTurn: 3, failed: false, readTurn: 3, manualUnread: false }
  relayNew.streams[0].gate.push({ type: 'baseline', items: [rNewRec] })
  assert.deepEqual(await nextFrame(), { type: 'changed', state: { ...rNewRec, sessionId: toVirtual('11111111', 's-1') } })

  controller.abort()
  localGate.finish()
  handle.uninstall()
})

async function checkUnsupportedStream(code) {
  const gateway = new FakeTypertGateway()
  const localGate = createGate()
  const origOpen = gateway.openWireStream.bind(gateway)
  gateway.openWireStream = (endpoint, ...rest) =>
    endpoint === 'sessionStatus/follow' ? localGate.iterable : origOpen(endpoint, ...rest)

  const relay = createControllableRelay({
    handshakeInfo: { relayProtocol: 1, serverId: '11111111', serverName: 'S-old', dshVersion: '0.2.1-rc.5', fingerprints: {} },
  })
  const origOpenStream = relay.openStream.bind(relay)
  let openAttempts = 0
  let rejectUnsupported = true
  relay.openStream = (namespace, method, args, signal, options) => {
    if (namespace === 'sessionStatus' && method === 'follow') {
      openAttempts += 1
      if (rejectUnsupported) {
        return (async function* () {
          throw new RelayError(code, code, 403)
        })()
      }
    }
    return origOpenStream(namespace, method, args, signal, options)
  }

  const scheduledTimers = []
  const poolEntries = [
    { id: 'e1', serverId: '11111111', serverName: 'S-old', displayName: 'S-old', client: relay },
  ]
  const pool = {
    entries: () => poolEntries,
    getByServerId: (sid) => poolEntries.find((e) => e.serverId === sid),
  }
  const handle = installIntercept({
    raw: gateway,
    pool,
    getServerId: () => undefined,
    clock: {
      now: () => 0,
      setTimeout: (fn) => { scheduledTimers.push(fn); return scheduledTimers.length },
      clearTimeout: () => {},
      random: () => 0.5,
    },
    log: () => {},
  })

  const controller1 = new AbortController()
  const stream1 = await gateway.wireTap('sessionStatus/follow', { args: {} }, undefined, gateway.operatorPeer(), controller1.signal, { signal: controller1.signal })
  const iter1 = stream1[Symbol.asyncIterator]()
  localGate.push({ type: 'baseline', items: [] })
  assert.deepEqual((await iter1.next()).value, { type: 'baseline', items: [] })

  await waitUntil(() => openAttempts === 1)
  await new Promise((r) => setTimeout(r, 25))
  assert.equal(scheduledTimers.length, 0, code + ' must not arm a reopen timer')
  assert.equal(handle.diagnostics().recentFailures.some((f) => f.code === code), false)

  relay.transition('online')
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(openAttempts, 1)

  const controller2 = new AbortController()
  const stream2 = await gateway.wireTap('sessionStatus/follow', { args: {} }, undefined, gateway.operatorPeer(), controller2.signal, { signal: controller2.signal })
  const iter2 = stream2[Symbol.asyncIterator]()
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(openAttempts, 1)

  rejectUnsupported = false
  relay.transition('offline')
  relay.handshakeInfo = { relayProtocol: 1, serverId: '11111111', serverName: 'S-new', dshVersion: '0.2.3-alpha.2', fingerprints: { sessionStatus: 1 } }
  relay.transition('online')

  await waitUntil(() => openAttempts >= 2)
  const upgradedRec = { sessionId: 's-1', completedTurn: 1, failed: false, readTurn: 0, manualUnread: false }
  const activeRemote = relay.streams[relay.streams.length - 1]
  activeRemote.gate.push({ type: 'baseline', items: [upgradedRec] })
  assert.deepEqual((await iter1.next()).value, {
    type: 'changed',
    state: { ...upgradedRec, sessionId: toVirtual('11111111', 's-1') },
  })

  controller1.abort()
  controller2.abort()
  void iter2.return?.()
  localGate.finish()
  handle.uninstall()
}

for (const code of ['forbidden-method', 'gateway/invocation-unavailable']) {
  test('PR78-R3-L1: skip stream reopen until reconnect after ' + code, () => checkUnsupportedStream(code))
}

test('D23-a3 /side: session/fork preserves origin:side, virtualizes child id, and virtualizes workspace-attach-failed details', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  relay.invokeValue = { sessionId: 'side-child-1' }
  const { handle } = install(gateway, relay)

  const forked = await gateway.rpcBridge(
    'session/fork',
    { args: { request: { sessionId: VIRTUAL_ID, origin: 'side' } } },
    undefined,
    undefined,
  )
  assert.equal(forked.ok, true)
  assert.deepEqual(relay.invokes[0].args, { request: { sessionId: LOCAL_ID, origin: 'side' } })
  assert.deepEqual(forked.value, { sessionId: toVirtual(SERVER_ID, 'side-child-1') })

  relay.invokeThrow = new RelayError('session/workspace-attach-failed', 'attach failed', 200, undefined, {
    sessionId: 'side-child-2',
    workspaceId: 'ws-1',
  })
  const partialFail = await gateway.rpcBridge(
    'session/fork',
    { args: { request: { sessionId: VIRTUAL_ID, origin: 'side' } } },
    undefined,
    undefined,
  )
  assert.equal(partialFail.ok, false)
  assert.equal(partialFail.error.code, 'session/workspace-attach-failed')
  assert.deepEqual(partialFail.error.details, {
    sessionId: toVirtual(SERVER_ID, 'side-child-2'),
    workspaceId: toVirtual(SERVER_ID, 'ws-1'),
  })

  // alpha.4 sidechat/fork: unwraps request.sessionId, virtualizes child sessionId,
  // and virtualizes session/workspace-attach-failed details.
  relay.invokeThrow = undefined
  relay.invokes.length = 0
  relay.invokeValue = { sessionId: 'side-child-3' }
  const sideForked = await gateway.rpcBridge(
    'sidechat/fork',
    { args: { request: { sessionId: VIRTUAL_ID } } },
    undefined,
    undefined,
  )
  assert.equal(sideForked.ok, true)
  assert.deepEqual(relay.invokes[0].args, { request: { sessionId: LOCAL_ID } })
  assert.deepEqual(sideForked.value, { sessionId: toVirtual(SERVER_ID, 'side-child-3') })

  relay.invokeThrow = new RelayError('session/workspace-attach-failed', 'attach failed', 200, undefined, {
    sessionId: 'side-child-4',
    workspaceId: 'ws-2',
  })
  const sidePartialFail = await gateway.rpcBridge(
    'sidechat/fork',
    { args: { request: { sessionId: VIRTUAL_ID } } },
    undefined,
    undefined,
  )
  assert.equal(sidePartialFail.ok, false)
  assert.equal(sidePartialFail.error.code, 'session/workspace-attach-failed')
  assert.deepEqual(sidePartialFail.error.details, {
    sessionId: toVirtual(SERVER_ID, 'side-child-4'),
    workspaceId: toVirtual(SERVER_ID, 'ws-2'),
  })

  // alpha.4 messageFeedback/* throws RemoteError('session/not-found', ..., { sessionId })
  relay.invokeThrow = new RelayError('session/not-found', 'session is not live', 200, undefined, {
    sessionId: LOCAL_ID,
  })
  const fbErr = await gateway.rpcBridge(
    'messageFeedback/list',
    { args: { request: { sessionId: VIRTUAL_ID } } },
    undefined,
    undefined,
  )
  assert.equal(fbErr.ok, false)
  assert.equal(fbErr.error.code, 'session/not-found')
  assert.deepEqual(fbErr.error.details, { sessionId: VIRTUAL_ID })

  handle.uninstall()
})

test('alpha.4 environmentOption/*: virtualizes handles, routes listDirectories, and checks origin parity on setSelection', async () => {
  const gateway = new FakeTypertGateway()
  gateway.spec.rpc = {
    'environmentOption/listDirectories': {
      ok: true,
      value: { path: '/local', root: '/', crumbs: [], directories: [], truncated: false },
    },
  }
  const relay = createFakeRelay()
  relay.invokeValues['environmentOption/state'] = {
    hosts: [{ handle: 'ssh-prod', displayName: 'Prod' }],
    selection: { host: 'ssh-prod', cwd: '/srv/app' },
    startDirectory: '/srv',
  }
  relay.invokeValues['environmentOption/listDirectories'] = {
    path: '/srv/app',
    root: '/',
    crumbs: [],
    directories: [{ name: 'src', path: '/srv/app/src', hidden: false }],
    truncated: false,
  }
  relay.invokeValues['environmentOption/setSelection'] = { host: 'ssh-prod', cwd: '/srv/app/src' }
  relay.invokeValues['environmentOption/clearSelection'] = undefined
  const { handle } = install(gateway, relay)

  // 1. state: unwraps sessionId, virtualizes hosts[*].handle and selection.host
  const stateRes = await gateway.rpcBridge('environmentOption/state', { args: { sessionId: VIRTUAL_ID } }, undefined, undefined)
  assert.equal(stateRes.ok, true)
  assert.deepEqual(relay.invokes[0].args, { sessionId: LOCAL_ID })
  assert.deepEqual(stateRes.value, {
    hosts: [{ handle: toVirtual(SERVER_ID, 'ssh-prod'), displayName: 'Prod' }],
    selection: { host: toVirtual(SERVER_ID, 'ssh-prod'), cwd: '/srv/app' },
    startDirectory: '/srv',
  })

  // 2. listDirectories: virtual handle routes to relay unwrapped; local handle passes to local gateway
  const remoteList = await gateway.rpcBridge(
    'environmentOption/listDirectories',
    { args: { handle: toVirtual(SERVER_ID, 'ssh-prod'), path: '/srv/app' } },
    undefined,
    undefined,
  )
  assert.equal(remoteList.ok, true)
  assert.deepEqual(relay.invokes[1].args, { handle: 'ssh-prod', path: '/srv/app' })
  assert.equal(remoteList.value.path, '/srv/app')

  const localList = await gateway.rpcBridge(
    'environmentOption/listDirectories',
    { args: { handle: 'local-ssh', path: '/local' } },
    undefined,
    undefined,
  )
  assert.equal(localList.ok, true)
  assert.equal(localList.value.path, '/local')
  assert.equal(relay.invokes.length, 2)

  // 3. setSelection: unwraps matching virtual handle & virtualizes returned host
  const setOk = await gateway.rpcBridge(
    'environmentOption/setSelection',
    { args: { sessionId: VIRTUAL_ID, handle: toVirtual(SERVER_ID, 'ssh-prod'), cwd: '/srv/app/src' } },
    undefined,
    undefined,
  )
  assert.equal(setOk.ok, true)
  assert.deepEqual(relay.invokes[2].args, { sessionId: LOCAL_ID, handle: 'ssh-prod', cwd: '/srv/app/src' })
  assert.deepEqual(setOk.value, { host: toVirtual(SERVER_ID, 'ssh-prod'), cwd: '/srv/app/src' })

  // 4. setSelection: refuses local session + virtual handle, remote session + local handle, and cross-server mismatch
  const badLocal = await gateway.rpcBridge(
    'environmentOption/setSelection',
    { args: { sessionId: 'local-sess', handle: toVirtual(SERVER_ID, 'ssh-prod'), cwd: '/srv' } },
    undefined,
    undefined,
  )
  assert.equal(badLocal.ok, false)
  assert.equal(badLocal.error.code, 'remote-unsupported')

  const badRemoteLocalHandle = await gateway.rpcBridge(
    'environmentOption/setSelection',
    { args: { sessionId: VIRTUAL_ID, handle: 'local-ssh', cwd: '/srv' } },
    undefined,
    undefined,
  )
  assert.equal(badRemoteLocalHandle.ok, false)
  assert.equal(badRemoteLocalHandle.error.code, 'remote-unsupported')

  const badCross = await gateway.rpcBridge(
    'environmentOption/setSelection',
    { args: { sessionId: VIRTUAL_ID, handle: toVirtual('deadbeef', 'ssh-other'), cwd: '/srv' } },
    undefined,
    undefined,
  )
  assert.equal(badCross.ok, false)
  assert.equal(badCross.error.code, 'remote-mismatch')

  // 5. listDirectories error details virtualize handle/host
  delete relay.invokeValues['environmentOption/listDirectories']
  relay.invokeThrow = new RelayError('environmentOption/unknown-host', 'unknown host', 200, undefined, { handle: 'ssh-prod' })
  const listErr = await gateway.rpcBridge(
    'environmentOption/listDirectories',
    { args: { handle: toVirtual(SERVER_ID, 'ssh-prod'), path: '/srv' } },
    undefined,
    undefined,
  )
  assert.equal(listErr.ok, false)
  assert.equal(listErr.error.code, 'environmentOption/unknown-host')
  assert.deepEqual(listErr.error.details, { handle: toVirtual(SERVER_ID, 'ssh-prod') })

  handle.uninstall()
})

test('0.3.0-alpha.1 execHostOption/*: virtualizes handles, routes listDirectories, and checks origin parity on setSelection', async () => {
  const gateway = new FakeTypertGateway()
  gateway.spec.rpc = {
    'execHostOption/listDirectories': {
      ok: true,
      value: { path: '/local', root: '/', home: '/home/local', crumbs: [], directories: [], truncated: false },
    },
  }
  const relay = createFakeRelay()
  relay.invokeValues['execHostOption/state'] = {
    hosts: [{ handle: 'ssh-prod', displayName: 'Prod' }],
    selection: { host: 'ssh-prod', cwd: '/srv/app' },
  }
  relay.invokeValues['execHostOption/listDirectories'] = {
    path: '/srv/app',
    root: '/',
    home: '/home/srv',
    crumbs: [],
    directories: [{ name: 'src', path: '/srv/app/src', hidden: false }],
    truncated: false,
  }
  relay.invokeValues['execHostOption/setSelection'] = { host: 'ssh-prod', cwd: '/srv/app/src' }
  relay.invokeValues['execHostOption/clearSelection'] = undefined
  const { handle } = install(gateway, relay)

  const stateRes = await gateway.rpcBridge('execHostOption/state', { args: { sessionId: VIRTUAL_ID } }, undefined, undefined)
  assert.equal(stateRes.ok, true)
  assert.deepEqual(relay.invokes[0].args, { sessionId: LOCAL_ID })
  assert.deepEqual(stateRes.value, {
    hosts: [{ handle: toVirtual(SERVER_ID, 'ssh-prod'), displayName: 'Prod' }],
    selection: { host: toVirtual(SERVER_ID, 'ssh-prod'), cwd: '/srv/app' },
  })

  const remoteList = await gateway.rpcBridge(
    'execHostOption/listDirectories',
    { args: { handle: toVirtual(SERVER_ID, 'ssh-prod'), path: '/srv/app' } },
    undefined,
    undefined,
  )
  assert.equal(remoteList.ok, true)
  assert.deepEqual(relay.invokes[1].args, { handle: 'ssh-prod', path: '/srv/app' })
  assert.equal(remoteList.value.path, '/srv/app')

  const localList = await gateway.rpcBridge(
    'execHostOption/listDirectories',
    { args: { handle: 'local-ssh', path: '/local' } },
    undefined,
    undefined,
  )
  assert.equal(localList.ok, true)
  assert.equal(localList.value.path, '/local')
  assert.equal(relay.invokes.length, 2)

  const setOk = await gateway.rpcBridge(
    'execHostOption/setSelection',
    { args: { sessionId: VIRTUAL_ID, handle: toVirtual(SERVER_ID, 'ssh-prod'), cwd: '/srv/app/src' } },
    undefined,
    undefined,
  )
  assert.equal(setOk.ok, true)
  assert.deepEqual(relay.invokes[2].args, { sessionId: LOCAL_ID, handle: 'ssh-prod', cwd: '/srv/app/src' })
  assert.deepEqual(setOk.value, { host: toVirtual(SERVER_ID, 'ssh-prod'), cwd: '/srv/app/src' })

  const clearOk = await gateway.rpcBridge(
    'execHostOption/clearSelection',
    { args: { sessionId: VIRTUAL_ID } },
    undefined,
    undefined,
  )
  assert.equal(clearOk.ok, true)
  assert.deepEqual(relay.invokes[3].args, { sessionId: LOCAL_ID })

  const badLocal = await gateway.rpcBridge(
    'execHostOption/setSelection',
    { args: { sessionId: 'local-sess', handle: toVirtual(SERVER_ID, 'ssh-prod'), cwd: '/srv' } },
    undefined,
    undefined,
  )
  assert.equal(badLocal.ok, false)
  assert.equal(badLocal.error.code, 'remote-unsupported')

  const badRemoteLocalHandle = await gateway.rpcBridge(
    'execHostOption/setSelection',
    { args: { sessionId: VIRTUAL_ID, handle: 'local-ssh', cwd: '/srv' } },
    undefined,
    undefined,
  )
  assert.equal(badRemoteLocalHandle.ok, false)
  assert.equal(badRemoteLocalHandle.error.code, 'remote-unsupported')

  const badCross = await gateway.rpcBridge(
    'execHostOption/setSelection',
    { args: { sessionId: VIRTUAL_ID, handle: toVirtual('deadbeef', 'ssh-other'), cwd: '/srv' } },
    undefined,
    undefined,
  )
  assert.equal(badCross.ok, false)
  assert.equal(badCross.error.code, 'remote-mismatch')

  delete relay.invokeValues['execHostOption/listDirectories']
  relay.invokeThrow = new RelayError('execHostOption/refused', 'session locked', 200, undefined, { host: 'ssh-prod', reason: 'sessionLocked' })
  const listErr = await gateway.rpcBridge(
    'execHostOption/listDirectories',
    { args: { handle: toVirtual(SERVER_ID, 'ssh-prod'), path: '/srv' } },
    undefined,
    undefined,
  )
  assert.equal(listErr.ok, false)
  assert.equal(listErr.error.code, 'execHostOption/refused')
  assert.deepEqual(listErr.error.details, { host: toVirtual(SERVER_ID, 'ssh-prod'), reason: 'sessionLocked' })

  handle.uninstall()
})

test('0.3.0-alpha.1: agentPresets/composed, sidechat/archiveUnused, terminal/handBack, and rewind/rewind rewrite ids and error details', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  const { handle } = install(gateway, relay)

  // agentPresets/composed: unwraps agentId, virtualizes non-empty preset string, passes null through
  relay.invokeValues['agentPresets/composed'] = 'reviewer'
  const composedHit = await gateway.rpcBridge('agentPresets/composed', { args: { agentId: VIRTUAL_ID } }, undefined, undefined)
  assert.equal(composedHit.ok, true)
  assert.deepEqual(relay.invokes[0].args, { agentId: LOCAL_ID })
  assert.equal(composedHit.value, toVirtual(SERVER_ID, 'reviewer'))

  relay.invokeValues['agentPresets/composed'] = null
  const composedNull = await gateway.rpcBridge('agentPresets/composed', { args: { agentId: VIRTUAL_ID } }, undefined, undefined)
  assert.equal(composedNull.ok, true)
  assert.equal(composedNull.value, null)

  // sidechat/archiveUnused: unwraps request.sessionId and passes { archived } through
  relay.invokeValues['sidechat/archiveUnused'] = { archived: true }
  const archiveRes = await gateway.rpcBridge('sidechat/archiveUnused', { args: { request: { sessionId: VIRTUAL_ID } } }, undefined, undefined)
  assert.equal(archiveRes.ok, true)
  assert.deepEqual(relay.invokes[2].args, { request: { sessionId: LOCAL_ID } })
  assert.deepEqual(archiveRes.value, { archived: true })

  // terminal/handBack: unwraps agentId and forwards outcome
  relay.invokeValues['terminal/handBack'] = 'needs-confirmation'
  const handBackRes = await gateway.rpcBridge('terminal/handBack', { args: { agentId: VIRTUAL_ID, id: 'term-1', confirmed: false } }, undefined, undefined)
  assert.equal(handBackRes.ok, true)
  assert.deepEqual(relay.invokes[3].args, { agentId: LOCAL_ID, id: 'term-1', confirmed: false })
  assert.equal(handBackRes.value, 'needs-confirmation')

  // rewind/rewind: unwraps request.sessionId, virtualizes newSessionId, keeps sourceArchived,
  // virtualizes rewind/in-flight & session/fork-unavailable details, and turns
  // session/workspace-attach-failed into terminal gateway/internal.
  relay.invokeValues['rewind/rewind'] = { newSessionId: 'rewound-9', sourceArchived: true }
  const rewindOk = await gateway.rpcBridge(
    'rewind/rewind',
    { args: { request: { sessionId: VIRTUAL_ID, retractedUserMessageId: 'msg-1' } } },
    undefined,
    undefined,
  )
  assert.equal(rewindOk.ok, true)
  assert.deepEqual(relay.invokes[4].args, { request: { sessionId: LOCAL_ID, retractedUserMessageId: 'msg-1' } })
  assert.deepEqual(rewindOk.value, { newSessionId: toVirtual(SERVER_ID, 'rewound-9'), sourceArchived: true })

  delete relay.invokeValues['rewind/rewind']
  for (const [code, details, expectedDetails] of [
    ['rewind/in-flight', { sessionId: LOCAL_ID }, { sessionId: VIRTUAL_ID }],
    ['session/fork-unavailable', { sessionId: LOCAL_ID }, { sessionId: VIRTUAL_ID }],
  ]) {
    relay.invokeThrow = new RelayError(code, 'err', 200, undefined, details)
    const errRes = await gateway.rpcBridge(
      'rewind/rewind',
      { args: { request: { sessionId: VIRTUAL_ID, retractedUserMessageId: 'msg-2' } } },
      undefined,
      undefined,
    )
    assert.equal(errRes.ok, false, code)
    assert.equal(errRes.error.code, code)
    assert.deepEqual(errRes.error.details, expectedDetails, code)
  }

  relay.invokeThrow = new RelayError(
    'session/workspace-attach-failed',
    'session "rewound-10" could not attach to workspace "ws-9"',
    200,
    undefined,
    { sessionId: 'rewound-10', workspaceId: 'ws-9' },
  )
  const attachErrRes = await gateway.rpcBridge(
    'rewind/rewind',
    { args: { request: { sessionId: VIRTUAL_ID, retractedUserMessageId: 'msg-2' } } },
    undefined,
    undefined,
  )
  assert.deepEqual(attachErrRes, {
    ok: false,
    error: { code: 'gateway/internal', message: 'rewind failed: workspace attachment failed', details: {} },
  })
  assert.equal(attachErrRes.error.message.includes('rewound-10'), false)
  assert.equal(attachErrRes.error.message.includes('ws-9'), false)

  relay.invokeThrow = new RelayError('not-shared', 'not-shared', 403)
  const notSharedErrRes = await gateway.rpcBridge(
    'rewind/rewind',
    { args: { request: { sessionId: VIRTUAL_ID, retractedUserMessageId: 'msg-3' } } },
    undefined,
    undefined,
  )
  assert.equal(notSharedErrRes.ok, false)
  assert.equal(notSharedErrRes.error.code, 'not-shared')
  assert.deepEqual(notSharedErrRes.error.details, {})

  handle.uninstall()
})

test('0.4.0-alpha.1: workspace/updateEnvironment and workspace/checkResources stay local-only, workspace/insertSessionBefore virtualizes defaultEnvironmentId, and session/page stays registered', async () => {
  assert.equal(CLIENT_METHOD_FIELDS['workspace/updateEnvironment'], undefined)
  assert.equal(CLIENT_METHOD_FIELDS['workspace/checkResources'], undefined)
  assert.deepEqual(CLIENT_METHOD_FIELDS['session/page'], ['request.address'])

  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  const { handle } = install(gateway, relay)

  // workspace/updateEnvironment stays local-only (consistent with workspace/rename, create, delete):
  // - a virtual (remote) environmentId is refused client-side as remote-unsupported (never relayed)
  const epochEnvVirtual = toVirtual(SERVER_ID, '#2~env-1')
  const resources = [
    { kind: 'dir', path: '/srv/w-1' },
    { kind: 'dir', path: '/srv/shared' },
  ]
  const remoteUpdateRes = await gateway.rpcBridge(
    'workspace/updateEnvironment',
    {
      args: {
        request: {
          environmentId: epochEnvVirtual,
          resources,
        },
      },
    },
    undefined,
    undefined,
  )
  assert.equal(remoteUpdateRes.ok, false)
  assert.equal(remoteUpdateRes.error.code, 'remote-unsupported')
  assert.equal(relay.invokes.length, 0, 'workspace/updateEnvironment never enters the relay')
  assert.equal(gateway.rpcCalls.length, 0, 'virtual environmentId does not leak to local gateway')

  // - a local environmentId passes straight to the local gateway (0 relay invokes)
  const localUpdateRes = await gateway.rpcBridge(
    'workspace/updateEnvironment',
    {
      args: {
        request: {
          environmentId: 'env-local',
          resources: [{ kind: 'dir', path: '/local/repo' }],
        },
      },
    },
    undefined,
    undefined,
  )
  assert.equal(localUpdateRes.ok, true)
  assert.equal(relay.invokes.length, 0, 'local workspace/updateEnvironment never enters the relay')
  assert.equal(gateway.rpcCalls.length, 1)
  assert.equal(gateway.rpcCalls[0].endpoint, 'workspace/updateEnvironment')

  // workspace/checkResources carries only { resources } and stays local-only
  const checkRes = await gateway.rpcBridge(
    'workspace/checkResources',
    {
      args: {
        request: {
          resources: [{ kind: 'dir', path: '/srv/missing' }],
        },
      },
    },
    undefined,
    undefined,
  )
  assert.equal(checkRes.ok, true)
  assert.equal(relay.invokes.length, 0, 'workspace/checkResources never enters the relay')
  assert.equal(gateway.rpcCalls.length, 2)
  assert.equal(gateway.rpcCalls[1].endpoint, 'workspace/checkResources')

  // workspace/insertSessionBefore virtualizes returned workspace.defaultEnvironmentId
  relay.invokeValues['workspace/insertSessionBefore'] = {
    workspace: {
      workspaceId: 'w-1',
      name: 'Alpha',
      path: '/srv/w-1',
      defaultEnvironmentId: 'env-1',
      sessionIds: ['S-1'],
    },
  }
  const insertRes = await gateway.rpcBridge(
    'workspace/insertSessionBefore',
    {
      args: {
        request: {
          workspaceId: toVirtual(SERVER_ID, 'w-1'),
          sessionId: toVirtual(SERVER_ID, 'S-1'),
        },
      },
    },
    undefined,
    undefined,
  )
  assert.equal(insertRes.ok, true)
  assert.equal(relay.invokes.length, 1)
  assert.equal(insertRes.value.workspace.workspaceId, toVirtual(SERVER_ID, 'w-1'))
  assert.equal(insertRes.value.workspace.defaultEnvironmentId, toVirtual(SERVER_ID, 'env-1'))

  handle.uninstall()
})

test('0.4.0-alpha.1: session/events, session/resumeQueue, agentPresets/label, and worktreeUi/* forward and rewrite ids', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  const historyCache = createSessionHistoryCache()
  const { handle } = install(gateway, relay, { historyCache, lang: 'zh' })

  // session/events forwards request.address and participates in historyCache using real SessionEventsPage shape
  relay.invokeValues['session/events'] = {
    records: [{ type: 'event', event: { type: 'user/message', seq: 1, time: 1700000000000, data: { text: 'hi' } } }],
    hasMore: false,
    cursor: 10,
  }
  const eventsArgs = {
    request: {
      address: { kind: 'session', sessionId: VIRTUAL_ID },
      beforeSeq: 5,
      throughSeq: 10,
      maxMessages: 20,
    },
  }
  const ev1 = await gateway.rpcBridge('session/events', { args: eventsArgs }, undefined, undefined)
  assert.equal(ev1.ok, true)
  assert.equal(relay.invokes.length, 1)
  assert.equal(relay.invokes[0].namespace, 'session')
  assert.equal(relay.invokes[0].method, 'events')
  assert.equal(relay.invokes[0].args.request.address.sessionId, LOCAL_ID)
  // Second identical read hits historyCache without hitting relay again
  const ev2 = await gateway.rpcBridge('session/events', { args: eventsArgs }, undefined, undefined)
  assert.equal(ev2.ok, true)
  assert.deepEqual(ev2.value, ev1.value)
  assert.equal(relay.invokes.length, 1, 'session/events page read should be cached like session/page')
  // Different throughSeq misses cache and hits relay
  relay.invokeValues['session/events'] = {
    records: [{ type: 'event', event: { type: 'user/message', seq: 2, time: 1700000001000, data: { text: 'next' } } }],
    hasMore: false,
    cursor: 15,
  }
  const ev3 = await gateway.rpcBridge(
    'session/events',
    { args: { request: { ...eventsArgs.request, throughSeq: 15 } } },
    undefined,
    undefined,
  )
  assert.equal(ev3.ok, true)
  assert.equal(ev3.value.cursor, 15)
  assert.equal(relay.invokes.length, 2, 'different throughSeq must bypass stale cache entry')

  // session/resumeQueue unwraps request.sessionId and returns { accepted: true }
  relay.invokeValues['session/resumeQueue'] = { accepted: true }
  const resumeRes = await gateway.rpcBridge('session/resumeQueue', { args: { request: { sessionId: VIRTUAL_ID } } }, undefined, undefined)
  assert.equal(resumeRes.ok, true)
  assert.deepEqual(resumeRes.value, { accepted: true })
  assert.deepEqual(relay.invokes[2].args, { request: { sessionId: LOCAL_ID } })

  // agentPresets/label virtualizes id, resolves built-in chat preset name + server tag, preserves custom name, and passes null through
  relay.invokeValues['agentPresets/label'] = { id: 'chat', description: 'Built-in chat' }
  const labelBuiltIn = await gateway.rpcBridge('agentPresets/label', { args: { agentId: VIRTUAL_ID } }, undefined, undefined)
  assert.equal(labelBuiltIn.ok, true)
  assert.deepEqual(relay.invokes[3].args, { agentId: LOCAL_ID })
  assert.deepEqual(labelBuiltIn.value, {
    id: toVirtual(SERVER_ID, 'chat'),
    name: '[测试服务器] 聊天模式',
    description: 'Built-in chat',
  })

  relay.invokeValues['agentPresets/label'] = { id: 'custom-1', name: 'Ops Reviewer' }
  const labelCustom = await gateway.rpcBridge('agentPresets/label', { args: { agentId: VIRTUAL_ID } }, undefined, undefined)
  assert.equal(labelCustom.ok, true)
  assert.deepEqual(labelCustom.value, {
    id: toVirtual(SERVER_ID, 'custom-1'),
    name: '[测试服务器] Ops Reviewer',
  })

  relay.invokeValues['agentPresets/label'] = null
  const labelNull = await gateway.rpcBridge('agentPresets/label', { args: { agentId: VIRTUAL_ID } }, undefined, undefined)
  assert.equal(labelNull.ok, true)
  assert.equal(labelNull.value, null)

  // worktreeUi/* read/write invokes and follow stream unwrap sessionId
  assert.equal(isRemoteWrite('worktreeUi/follow'), false)
  assert.equal(isRemoteWrite('worktreeUi/revisit'), false)
  assert.equal(isRemoteWrite('worktreeUi/worktreeBases'), false)
  assert.equal(isRemoteWrite('worktreeUi/worktreeCleanup'), false)
  assert.equal(isRemoteWrite('forgePanel/worktreeCleanup'), false)
  assert.equal(isRemoteWrite('worktreeUi/requestWorktree'), true)
  assert.equal(isRemoteWrite('session/resumeQueue'), true)
  assert.equal(isRemoteWrite('session/events'), false)
  assert.equal(isRemoteWrite('agentPresets/label'), false)

  relay.invokeValues['worktreeUi/worktreeBases'] = { current: { ref: 'refs/heads/main', name: 'main' }, defaults: [], local: [], remotes: [] }
  const wtBases = await gateway.rpcBridge('worktreeUi/worktreeBases', { args: { sessionId: VIRTUAL_ID, query: '' } }, undefined, undefined)
  assert.equal(wtBases.ok, true)
  assert.equal(relay.invokes[6].namespace, 'worktreeUi')
  assert.equal(relay.invokes[6].method, 'worktreeBases')
  assert.equal(relay.invokes[6].args.sessionId, LOCAL_ID)

  // worktreeCleanup supports immediate read (revision: null) and revision-wait without being treated as a write
  relay.invokeValues['worktreeUi/worktreeCleanup'] = { revision: 3, status: 'scheduled' }
  const wtCleanupNow = await gateway.rpcBridge('worktreeUi/worktreeCleanup', { args: { sessionId: VIRTUAL_ID, revision: null } }, undefined, undefined)
  assert.equal(wtCleanupNow.ok, true)
  assert.deepEqual(wtCleanupNow.value, { revision: 3, status: 'scheduled' })
  assert.deepEqual(relay.invokes[7].args, { sessionId: LOCAL_ID, revision: null })

  relay.invokeValues['worktreeUi/worktreeCleanup'] = { revision: 3, status: 'removed' }
  const wtCleanupWait = await gateway.rpcBridge('worktreeUi/worktreeCleanup', { args: { sessionId: VIRTUAL_ID, revision: 3 } }, undefined, undefined)
  assert.equal(wtCleanupWait.ok, true)
  assert.deepEqual(wtCleanupWait.value, { revision: 3, status: 'removed' })
  assert.deepEqual(relay.invokes[8].args, { sessionId: LOCAL_ID, revision: 3 })

  relay.invokeValues['worktreeUi/requestWorktree'] = undefined
  const wtReq = await gateway.rpcBridge('worktreeUi/requestWorktree', { args: { sessionId: VIRTUAL_ID, from: 'main', name: 'feat-x' } }, undefined, undefined)
  assert.equal(wtReq.ok, true)
  assert.deepEqual(relay.invokes[9].args, { sessionId: LOCAL_ID, from: 'main', name: 'feat-x' })

  // True write is rejected offline while worktreeCleanup is not blocked by the offline write gate
  relay.transition('offline')
  const wtWriteOffline = await gateway.rpcBridge('worktreeUi/requestWorktree', { args: { sessionId: VIRTUAL_ID, from: 'main', name: 'feat-y' } }, undefined, undefined)
  assert.equal(wtWriteOffline.ok, false)
  assert.equal(wtWriteOffline.error.code, 'remote-offline')
  relay.transition('online')

  assert.equal(SESSION_STREAM_HOLD_ENDPOINTS.has('worktreeUi/follow'), false)
  relay.streamFrames = [
    { directory: '/srv/repo', checkout: { state: 'none' }, worktree: { state: 'idle', blocker: null } },
  ]
  const wtFrames = await drained(
    gateway.wireTap('worktreeUi/follow', { args: { sessionId: VIRTUAL_ID } }, undefined, undefined, undefined, { signal: undefined }),
  )
  assert.equal(relay.streams.length, 1)
  assert.equal(relay.streams[0].namespace, 'worktreeUi')
  assert.equal(relay.streams[0].method, 'follow')
  assert.deepEqual(relay.streams[0].args, { sessionId: LOCAL_ID })
  assert.equal(wtFrames.length, 1)
  assert.equal(wtFrames[0].directory, '/srv/repo')

  handle.uninstall()
})

test('0.4.0-alpha.1 compat: rewriteFrame fills missing 0.3 fields in forgePanel/follow without overwriting 0.4 fields', () => {
  const created = {
    path: '/srv/wt/feat',
    branch: 'feat',
    from: 'refs/heads/main',
    baseCommit: 'abcdef1',
    repositoryRoot: '/srv/repo',
  }
  const missing = { branchExists: true }
  const restoration = { phase: 'prepare' }
  const slimFrame = {
    directory: '/srv/wt/feat',
    checkout: { state: 'ready', checkout: { root: '/srv/wt/feat', branch: 'feat', linked: true, commit: 'abcdef1' } },
    repository: null,
    readiness: null,
    changeRequests: [],
    worktree: { created, missing, restoration },
    local: null,
  }
  const normalized = rewriteFrame('forgePanel/follow', slimFrame, SERVER_ID)
  assert.deepEqual(normalized.worktree, {
    editable: false,
    blocker: null,
    namePrefix: '',
    request: null,
    created,
    creation: null,
    failure: null,
    missing,
    restoration,
    waiting: null,
  })
  // Simulate 0.3 WorktreeToggle field access paths with zero TypeError
  assert.equal(normalized.worktree.editable, false)
  assert.equal(normalized.worktree.request === null ? null : normalized.worktree.request.from, null)
  assert.equal(normalized.worktree.creation !== null, false)

  // Full 0.3 frame returns exact original reference untouched
  const fullFrame = {
    ...slimFrame,
    worktree: {
      editable: true,
      blocker: null,
      namePrefix: 'dsh-',
      request: { from: 'refs/heads/main', name: 'feat' },
      created: null,
      creation: null,
      failure: null,
      missing: null,
      restoration: null,
      waiting: null,
    },
  }
  assert.equal(rewriteFrame('forgePanel/follow', fullFrame, SERVER_ID), fullFrame)
})

test('worktreeUi/follow reopens in place after post-first-frame relay outage and stops on abort, unshared, or unsupported', async () => {
  const createQueue = () => {
    const items = []
    const waiters = []
    let closed = false
    let err
    const wake = () => {
      while (waiters.length > 0 && (items.length > 0 || err !== undefined || closed)) {
        const w = waiters.shift()
        if (items.length > 0) w.resolve({ value: items.shift(), done: false })
        else if (err !== undefined) {
          const e = err
          err = undefined
          w.reject(e)
        } else w.resolve({ value: undefined, done: true })
      }
    }
    return {
      push(v) { items.push(v); wake() },
      fail(e) { err = e; wake() },
      finish() { closed = true; wake() },
      iterable: {
        [Symbol.asyncIterator]() {
          return {
            next() {
              if (items.length > 0) return Promise.resolve({ value: items.shift(), done: false })
              if (err !== undefined) {
                const e = err
                err = undefined
                return Promise.reject(e)
              }
              if (closed) return Promise.resolve({ value: undefined, done: true })
              return new Promise((resolve, reject) => { waiters.push({ resolve, reject }) })
            },
          }
        },
      },
    }
  }

  // 1. Outage after first frame reopens in place and delivers new WorktreeUiState without local reset
  {
    const gateway = new FakeTypertGateway()
    const relay = createFakeRelay()
    const queues = []
    relay.openStream = (namespace, method, args) => {
      const q = createQueue()
      queues.push(q)
      relay.streams.push({ namespace, method, args })
      return q.iterable
    }
    const { handle } = install(gateway, relay)
    const ac = new AbortController()
    const received = []
    const done = (async () => {
      for await (const frame of await gateway.wireTap(
        'worktreeUi/follow',
        { args: { sessionId: VIRTUAL_ID } },
        undefined,
        undefined,
        ac.signal,
        { signal: ac.signal },
      )) {
        received.push(frame)
      }
    })()

    await waitFor(() => queues.length >= 1, { timeoutMs: 2000, intervalMs: 0, maxIterations: 1000, label: 'worktreeUi/follow initial stream opened' })
    queues[0].push({ directory: '/srv/a', checkout: { state: 'none' }, worktree: { editable: true, blocker: null } })
    await waitFor(() => received.length >= 1, { timeoutMs: 2000, intervalMs: 5, label: 'worktreeUi/follow first frame received' })

    relay.transition('offline')
    queues[0].fail(new RelayError('offline', 'link down'))
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(queues.length, 1, 'waits while offline')

    relay.transition('online')
    await waitFor(() => queues.length >= 2, { timeoutMs: 2000, intervalMs: 5, label: 'worktreeUi/follow stream reopened after online' })
    queues[1].push({ directory: '/srv/b', checkout: { state: 'none' }, worktree: { editable: false, blocker: null } })
    await waitFor(() => received.length >= 2, { timeoutMs: 2000, intervalMs: 5, label: 'worktreeUi/follow second frame received' })
    assert.equal(received[0].directory, '/srv/a')
    assert.equal(received[1].directory, '/srv/b')

    ac.abort()
    queues[1].finish()
    await done
    handle.uninstall()
  }

  // 2. Abort during outage terminates immediately without reopening
  {
    const gateway = new FakeTypertGateway()
    const relay = createFakeRelay()
    const queues = []
    relay.openStream = () => {
      const q = createQueue()
      queues.push(q)
      return q.iterable
    }
    const { handle } = install(gateway, relay)
    const ac = new AbortController()
    const received = []
    const done = (async () => {
      for await (const frame of await gateway.wireTap(
        'worktreeUi/follow',
        { args: { sessionId: VIRTUAL_ID } },
        undefined,
        undefined,
        ac.signal,
        { signal: ac.signal },
      )) {
        received.push(frame)
      }
    })()
    await waitFor(() => queues.length >= 1, { timeoutMs: 2000, intervalMs: 0, maxIterations: 1000, label: 'worktreeUi/follow stream opened before outage abort' })
    queues[0].push({ directory: '/srv/a', checkout: { state: 'none' }, worktree: {} })
    await waitFor(() => received.length >= 1, { timeoutMs: 2000, intervalMs: 5, label: 'worktreeUi/follow frame received before outage abort' })

    relay.transition('offline')
    queues[0].fail(new RelayError('offline', 'link down'))
    await new Promise((r) => setTimeout(r, 10))
    ac.abort()
    await done
    assert.equal(queues.length, 1, 'aborted stream must not reopen')
    handle.uninstall()
  }

  // 3. unshared / forbidden-method / gateway/invocation-unavailable fail immediately without retry
  for (const code of ['unshared', 'not-shared', 'forbidden-method', 'gateway/invocation-unavailable']) {
    const gateway = new FakeTypertGateway()
    const relay = createFakeRelay()
    const queues = []
    relay.openStream = () => {
      const q = createQueue()
      queues.push(q)
      return q.iterable
    }
    const { handle } = install(gateway, relay)
    const ac = new AbortController()
    await assert.rejects(
      async () => {
        const stream = await gateway.wireTap(
          'worktreeUi/follow',
          { args: { sessionId: VIRTUAL_ID } },
          undefined,
          undefined,
          ac.signal,
          { signal: ac.signal },
        )
        const iter = stream[Symbol.asyncIterator]()
        const pending = iter.next()
        await waitFor(() => queues.length >= 1, { timeoutMs: 2000, intervalMs: 0, maxIterations: 1000, label: `worktreeUi/follow stream opened for ${code}` })
        queues[0].fail(new RelayError(code, code))
        await pending
      },
      (err) => err.code === code,
    )
    assert.equal(queues.length, 1, `${code} must not reopen`)
    ac.abort()
    handle.uninstall()
  }
})

test('R1/T2/T6: in-flight session/events returning after unshared or not-shared never repopulates cache; RPC not-shared never closes live session', async () => {
  for (const trigger of ['unshared', 'not-shared']) {
    const gateway = new FakeTypertGateway()
    const relay = createFakeRelay()
    const pendingPages = []
    const origInvoke = relay.invoke.bind(relay)
    relay.invoke = (namespace, method, args, signal) => {
      if (relay.state !== 'online') return Promise.reject(new RelayError('offline', 'offline'))
      if (namespace === 'session' && method === 'events') {
        return new Promise((resolve, reject) => {
          pendingPages.push({ resolve, reject })
        })
      }
      if (namespace === 'session' && method === 'rename' && trigger === 'not-shared') {
        return Promise.reject(new RelayError('not-shared', 'revoked', undefined, 'manual'))
      }
      return origInvoke(namespace, method, args, signal)
    }
    let failFollow
    relay.openStream = (_namespace, _method, _args, signal) => ({
      [Symbol.asyncIterator]() {
        let sent = false
        return {
          next() {
            if (!sent) {
              sent = true
              return Promise.resolve({
                value: { type: 'snapshot', cursor: 1, records: [], hasMore: false, header: { id: LOCAL_ID, cwd: '/srv/repo' } },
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

    const { handle } = install(gateway, relay)
    const ac = new AbortController()
    const followDone = (async () => {
      try {
        for await (const _frame of await gateway.wireTap(
          'session/follow',
          { args: { request: { address: { kind: 'session', sessionId: VIRTUAL_ID } } } },
          undefined,
          undefined,
          ac.signal,
          { signal: ac.signal },
        )) {
          // wait for closure
        }
      } catch {
        // expected on unshared
      }
    })()

    const pageArgs = {
      request: {
        address: { kind: 'session', sessionId: VIRTUAL_ID },
        beforeSeq: 5,
        throughSeq: 10,
        maxMessages: 20,
      },
    }
    const seedPageArgs = {
      request: {
        address: { kind: 'session', sessionId: VIRTUAL_ID },
        beforeSeq: 2,
        throughSeq: 10,
        maxMessages: 20,
      },
    }
    // Seed one cached page so stats().pageCount proves real eviction (T6)
    const seedPromise = gateway.rpcBridge('session/events', { args: seedPageArgs }, undefined, undefined)
    await waitFor(() => pendingPages.length >= 1, { timeoutMs: 2000, intervalMs: 5, label: 'seed session/events request captured' })
    pendingPages[0].resolve({
      records: [{ type: 'event', event: { type: 'user/message', seq: 1, time: 1700000000000, data: { text: 'seed' } } }],
      hasMore: false,
      cursor: 10,
    })
    assert.equal((await seedPromise).ok, true)
    assert.equal(handle.historyCacheStats().pageCount, 1)

    const inFlightPage = gateway.rpcBridge('session/events', { args: pageArgs }, undefined, undefined)
    await waitFor(() => pendingPages.length >= 2 && failFollow !== undefined, { timeoutMs: 2000, intervalMs: 5, label: 'in-flight session/events and session/follow registered' })

    if (trigger === 'unshared') {
      failFollow(new RelayError('unshared', 'gone', undefined, 'manual'))
      await waitFor(() => handle.diagnostics().closedSessions.length > 0, { timeoutMs: 2000, intervalMs: 5, label: 'unshared session recorded in closedSessions' })
      assert.deepEqual(handle.diagnostics().closedSessions, [{ sessionId: VIRTUAL_ID, reason: 'manual' }])
    } else {
      const revoked = await gateway.rpcBridge('session/rename', { args: { request: { sessionId: VIRTUAL_ID, title: 'x' } } }, undefined, undefined)
      assert.equal(revoked.ok, false)
      assert.equal(revoked.error.code, 'not-shared')
      // T2: RPC not-shared invalidates cache without falsely registering closedSessions
      assert.deepEqual(handle.diagnostics().closedSessions, [])
    }

    // Late-arriving in-flight session/events must neither repopulate cache nor clear closedSessions
    pendingPages[1].resolve({
      records: [{ type: 'event', event: { type: 'user/message', seq: 1, time: 1700000000000, data: { text: 'stale' } } }],
      hasMore: false,
      cursor: 10,
    })
    const lateRes = await inFlightPage
    assert.equal(lateRes.ok, true)
    assert.equal(handle.historyCacheStats().pageCount, 0, `${trigger}: stale in-flight page must not repopulate cache`)
    if (trigger === 'unshared') {
      assert.deepEqual(handle.diagnostics().closedSessions, [{ sessionId: VIRTUAL_ID, reason: 'manual' }], 'unshared: stale in-flight page must not clear closedSessions')
    }

    // Subsequent offline session/page must NOT hit the stale page
    relay.transition('offline')
    const offlinePage = await gateway.rpcBridge('session/page', { args: pageArgs }, undefined, undefined)
    assert.equal(offlinePage.ok, false, `${trigger}: offline session/page must miss after revocation`)
    ac.abort()
    await followDone
    handle.uninstall()
  }
})

test('T2: session/prompt referencing an unshared session B does not close live shared session A', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  relay.invokeThrow = new RelayError('not-shared', 'referenced session is not shared', undefined, 'manual')
  const { handle } = install(gateway, relay)
  const refUri = encodeSessionReferenceUri(toVirtual(SERVER_ID, 'other'))

  const promptRes = await gateway.rpcBridge(
    'session/prompt',
    {
      args: {
        request: {
          sessionId: VIRTUAL_ID,
          content: [{ type: 'text', text: `see ${refUri}` }],
        },
      },
    },
    undefined,
    undefined,
  )
  assert.equal(promptRes.ok, false)
  assert.equal(promptRes.error.code, 'not-shared')
  assert.deepEqual(handle.diagnostics().closedSessions, [], 'referencing an unshared session must not close session A')
  // Confirm the canonical URI was actually parsed and restored before sending to the relay
  assert.equal(relay.invokes.length, 1)
  assert.equal(
    relay.invokes[0].args.request.content[0].text,
    `see ${encodeSessionReferenceUri('other')}`,
  )
  handle.uninstall()
})

test('remote workspace management endpoints return specific localized (zh / en) remote-unsupported messages and neutral fallback for other workspace/* calls', async (t) => {
  const cases = [
    {
      endpoint: 'workspace/updateEnvironment',
      args: { request: { environmentId: toVirtual(SERVER_ID, '#2~env-1'), resources: [{ kind: 'dir', path: '/srv/w-1' }] } },
      zhMatch: /编辑远程工作区/,
      enMatch: /Editing remote workspaces/,
    },
    {
      endpoint: 'workspace/checkResources',
      args: { request: { environmentId: toVirtual(SERVER_ID, '#2~env-1'), resources: [{ kind: 'dir', path: '/srv/w-1' }] } },
      zhMatch: /编辑远程工作区/,
      enMatch: /Editing remote workspaces/,
    },
    {
      endpoint: 'workspace/rename',
      args: { request: { workspaceId: toVirtual(SERVER_ID, 'w-1'), name: 'Renamed' } },
      zhMatch: /重命名远程工作区/,
      enMatch: /Renaming remote workspaces/,
    },
    {
      endpoint: 'workspace/delete',
      args: { request: { workspaceId: toVirtual(SERVER_ID, 'w-1') } },
      zhMatch: /删除远程工作区/,
      enMatch: /Deleting remote workspaces/,
    },
    {
      endpoint: 'workspace/create',
      args: { request: { workspaceId: toVirtual(SERVER_ID, 'w-new'), path: '/srv/new' } },
      zhMatch: /创建远程工作区/,
      enMatch: /Creating remote workspaces/,
    },
    {
      endpoint: 'workspace/archiveAllSessions',
      args: { request: { workspaceId: toVirtual(SERVER_ID, 'w-1') } },
      zhMatch: /^远程工作区暂不支持此操作，请在服务端本机操作$/,
      enMatch: /^This action is not supported on remote workspaces yet — run it on the host machine$/,
    },
    {
      endpoint: 'workspace/insertBefore',
      args: { request: { workspaceId: toVirtual(SERVER_ID, 'w-1'), beforeWorkspaceId: 'lw-1' } },
      zhMatch: /^远程工作区暂不支持此操作，请在服务端本机操作$/,
      enMatch: /^This action is not supported on remote workspaces yet — run it on the host machine$/,
    },
  ]

  for (const lang of ['zh', 'en']) {
    const gateway = new FakeTypertGateway()
    const relay = createFakeRelay()
    // Even while offline / not connected, unsupported remote workspace endpoints still return remote-unsupported.
    relay.state = 'offline'
    relay.handshakeInfo = undefined
    const { handle } = install(gateway, relay, { lang })
    t.after(() => handle.uninstall())
    for (const tc of cases) {
      const res = await gateway.rpcBridge(tc.endpoint, { args: tc.args }, undefined, undefined)
      assert.equal(res.ok, false, `${lang} ${tc.endpoint} should fail`)
      assert.equal(res.error.code, 'remote-unsupported', `${lang} ${tc.endpoint} should return remote-unsupported`)
      assert.match(res.error.message, lang === 'zh' ? tc.zhMatch : tc.enMatch)
      assert.doesNotMatch(res.error.message, /远程会话|remote sessions/, `${lang} ${tc.endpoint} should not use generic session wording`)
    }
    assert.equal(relay.invokes.length, 0, `${lang}: remote workspace endpoints never enter relay`)
    assert.equal(gateway.rpcCalls.length, 0, `${lang}: virtual workspace IDs never reach local gateway`)

    // Local workspace calls remain completely unaffected.
    const localRename = await gateway.rpcBridge(
      'workspace/rename',
      { args: { request: { workspaceId: 'local-w-1', name: 'Local' } } },
      undefined,
      undefined,
    )
    assert.equal(localRename.ok, true)
    assert.equal(gateway.rpcCalls.length, 1)
    assert.equal(gateway.rpcCalls[0].endpoint, 'workspace/rename')
    handle.uninstall()
  }
})

test('workspace/checkResources without virtual IDs always passes through locally, even when a remote peer has the same path', async (t) => {
  const ac = new AbortController()
  t.after(() => ac.abort())
  const { gateway, localGate } = createMergeGateway(ac.signal)
  const relay = createControllableRelay()
  const { handle } = install(gateway, relay, { lang: 'zh' })
  t.after(() => handle.uninstall())

  const stream = await gateway.wireStream.open('workspace/follow', { args: {} }, undefined, undefined, ac.signal)
  const iter = stream[Symbol.asyncIterator]()
  t.after(() => iter.return?.())
  const firstFrame = iter.next()
  await waitForStream(relay, 1)
  const remoteStream = relay.streams[0]

  localGate.push({
    type: 'baseline',
    value: {
      items: [{ workspaceId: 'lw-1', name: 'Local', path: '/local/app', sessionIds: [] }],
      environments: [{ environmentId: 'le-1', resources: [{ kind: 'dir', path: '/local/extra' }] }],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  })
  remoteStream.gate.push({
    type: 'baseline',
    value: {
      items: [{ workspaceId: 'rw-1', name: 'Remote', path: '/srv/project', defaultEnvironmentId: 're-1', sessionIds: ['S-1'] }],
      environments: [{ environmentId: 're-1', resources: [{ kind: 'dir', path: '/srv/project' }, { kind: 'dir', path: '/srv/lib' }] }],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  })
  await firstFrame
  await iter.next()

  // Adding local /srv/lib to a local workspace (before it is saved in local environments)
  // must NOT be rejected just because a remote peer also has /srv/lib.
  const localAddSamePath = await gateway.rpcBridge(
    'workspace/checkResources',
    { args: { request: { resources: [{ kind: 'dir', path: '/srv/lib' }] } } },
    undefined,
    undefined,
  )
  assert.equal(localAddSamePath.ok, true)
  assert.equal(gateway.rpcCalls.length, 1)
  assert.equal(gateway.rpcCalls[0].endpoint, 'workspace/checkResources')
  assert.equal(relay.invokes.length, 0, 'workspace/checkResources must never be relayed')

  const localExisting = await gateway.rpcBridge(
    'workspace/checkResources',
    { args: { request: { resources: [{ kind: 'dir', path: '/local/app' }, { kind: 'dir', path: '/local/extra' }] } } },
    undefined,
    undefined,
  )
  assert.equal(localExisting.ok, true)
  assert.equal(gateway.rpcCalls.length, 2)
  assert.equal(relay.invokes.length, 0)
})

test('0.4.0-alpha.2 workspaceFiles location.hostId routing on invoke and stream (unwrap, mismatch, local-unsupported, plain passthrough)', async (t) => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  const { handle } = install(gateway, relay)
  t.after(() => handle.uninstall())

  relay.invokeValue = { content: 'ok' }
  const okInvoke = await gateway.rpcBridge(
    'workspaceFiles/read',
    { args: { workspaceFileScopeId: VIRTUAL_ID, location: { path: '/exec/a.ts', hostId: toVirtual(SERVER_ID, 'ssh-box') } } },
    undefined,
    undefined,
  )
  assert.deepEqual(okInvoke, { ok: true, value: { content: 'ok' } })
  assert.deepEqual(relay.invokes[0].args, { workspaceFileScopeId: LOCAL_ID, location: { path: '/exec/a.ts', hostId: 'ssh-box' } })

  const mismatchInvoke = await gateway.rpcBridge(
    'workspaceFiles/stat',
    { args: { workspaceFileScopeId: VIRTUAL_ID, location: { path: '/exec/a.ts', hostId: toVirtual('ffffffff', 'ssh-box') } } },
    undefined,
    undefined,
  )
  assert.equal(mismatchInvoke.ok, false)
  assert.equal(mismatchInvoke.error.code, 'remote-mismatch')
  assert.equal(relay.invokes.length, 1)

  const localVirtualInvoke = await gateway.rpcBridge(
    'workspaceFiles/list',
    { args: { workspaceFileScopeId: 'local-session', location: { path: '.', hostId: toVirtual(SERVER_ID, 'ssh-box') } } },
    undefined,
    undefined,
  )
  assert.equal(localVirtualInvoke.ok, false)
  assert.equal(localVirtualInvoke.error.code, 'remote-unsupported')
  assert.equal(gateway.rpcCalls.length, 0)

  const plainRemote = await gateway.rpcBridge(
    'workspaceFiles/readBytes',
    { args: { workspaceFileScopeId: VIRTUAL_ID, location: { path: '/exec/b.png', hostId: 'plain-host' }, options: {} } },
    undefined,
    undefined,
  )
  assert.equal(plainRemote.ok, true)
  assert.deepEqual(relay.invokes[1].args, { workspaceFileScopeId: LOCAL_ID, location: { path: '/exec/b.png', hostId: 'plain-host' }, options: {} })

  const plainLocal = await gateway.rpcBridge(
    'workspaceFiles/stat',
    { args: { workspaceFileScopeId: 'local-session', location: { path: '/local/a.txt', hostId: 'local-host' } } },
    undefined,
    undefined,
  )
  assert.equal(plainLocal.ok, true)
  assert.equal(gateway.rpcCalls.length, 1)

  relay.streamFrames = [{ type: 'changed', path: '/exec/a.ts' }]
  const streamOut = []
  for await (const f of await gateway.wireTap(
    'workspaceFiles/changes',
    { args: { workspaceFileScopeId: VIRTUAL_ID, location: { path: '/exec', hostId: toVirtual(SERVER_ID, 'ssh-box') } } },
    createFakeUplink(),
    undefined,
    undefined,
    { signal: undefined },
  )) {
    streamOut.push(f)
  }
  assert.deepEqual(streamOut, [{ type: 'changed', path: '/exec/a.ts' }])
  assert.deepEqual(relay.streams[0].args, { workspaceFileScopeId: LOCAL_ID, location: { path: '/exec', hostId: 'ssh-box' } })

  const mismatchUplink = createFakeUplink()
  assert.throws(
    () => gateway.wireTap(
      'workspaceFiles/changes',
      { args: { workspaceFileScopeId: VIRTUAL_ID, location: { path: '/exec', hostId: toVirtual('ffffffff', 'ssh-box') } } },
      mismatchUplink,
      undefined,
      undefined,
      { signal: undefined },
    ),
    (err) => err.code === 'remote-mismatch' && err.isDSHRemoteError === true,
  )
  assert.equal(mismatchUplink.returnCalled, true)

  const localVirtUplink = createFakeUplink()
  assert.throws(
    () => gateway.wireTap(
      'workspaceFiles/changes',
      { args: { workspaceFileScopeId: 'local-session', location: { path: '/exec', hostId: toVirtual(SERVER_ID, 'ssh-box') } } },
      localVirtUplink,
      undefined,
      undefined,
      { signal: undefined },
    ),
    (err) => err.code === 'remote-unsupported' && err.isDSHRemoteError === true,
  )
  assert.equal(localVirtUplink.returnCalled, true)
})

test('0.4.0-alpha.2 resolveRemoteFileScope: tracks workingDirectoryHost (raw hostId + execCwd) from session/control and session/follow', async (t) => {
  const ac = new AbortController()
  t.after(() => ac.abort())
  const { gateway, localGate } = createMergeGateway(ac.signal)
  const relay = createControllableRelay()
  const { handle } = install(gateway, relay)
  t.after(() => handle.uninstall())

  const ctrlStream = await gateway.wireStream.open('session/control', { args: {} }, undefined, undefined, ac.signal)
  const ctrlIter = ctrlStream[Symbol.asyncIterator]()
  t.after(() => ctrlIter.return?.())
  const firstCtrl = ctrlIter.next()
  await waitForStream(relay, 1)
  const remoteCtrl = relay.streams[0]
  localGate.push({ type: 'baseline', value: { projections: {} } })
  await firstCtrl

  remoteCtrl.gate.push({
    type: 'baseline',
    value: {
      projections: {
        's-exec-1': {
          asOfSeq: 2,
          values: { workingDirectoryHost: { id: toVirtual(SERVER_ID, 'ssh-alpha'), cwd: '/remote/alpha' } },
        },
      },
    },
  })
  await ctrlIter.next()
  assert.deepEqual(handle.resolveRemoteFileScope('/remote/alpha/chart.png'), {
    serverId: SERVER_ID,
    sessionId: 's-exec-1',
    hostId: 'ssh-alpha',
  })

  remoteCtrl.gate.push({
    type: 'projection',
    sessionId: 's-exec-2',
    seq: 3,
    changes: [{ key: 'workingDirectoryHost', val: { id: 'ssh-beta', cwd: '/remote/beta' } }],
  })
  await ctrlIter.next()
  assert.deepEqual(handle.resolveRemoteFileScope('/remote/beta/out.png'), {
    serverId: SERVER_ID,
    sessionId: 's-exec-2',
    hostId: 'ssh-beta',
  })

  remoteCtrl.gate.push({
    type: 'projection',
    sessionId: 's-exec-1',
    seq: 4,
    changes: [{ key: 'workingDirectoryHost', val: null }],
  })
  await ctrlIter.next()
  assert.equal(handle.resolveRemoteFileScope('/remote/alpha/chart.png'), undefined, 'cleared host removes execCwd match')

  const followAc = new AbortController()
  t.after(() => followAc.abort())
  const followStream = await gateway.wireTap(
    'session/follow',
    { args: { request: { address: { kind: 'session', sessionId: toVirtual(SERVER_ID, 's-follow-host') } } } },
    undefined,
    undefined,
    followAc.signal,
    { signal: followAc.signal },
  )
  const followIter = followStream[Symbol.asyncIterator]()
  t.after(() => followIter.return?.())
  const firstFollow = followIter.next()
  await waitForStream(relay, 2)
  relay.streams[1].gate.push({
    type: 'snapshot',
    cursor: 1,
    records: [],
    hasMore: false,
    header: { id: 's-follow-host', cwd: '/host/ws' },
    projections: { asOfSeq: 1, values: { workingDirectoryHost: { id: 'ssh-gamma', cwd: '/remote/gamma' } } },
  })
  await firstFollow

  assert.deepEqual(handle.resolveRemoteFileScope('/remote/gamma/pic.png'), {
    serverId: SERVER_ID,
    sessionId: 's-follow-host',
    hostId: 'ssh-gamma',
  })
  assert.deepEqual(handle.resolveRemoteFileScope('/tmp/unrelated.png'), {
    serverId: SERVER_ID,
    sessionId: 's-follow-host',
    hostId: 'ssh-gamma',
  }, 'active remote fallback carries hostId too')
})

test('0.4.0-alpha.2 resolveRemoteFileScope: omits projected hostId for legacy path-only dshVersion (0.3.0 / 0.4.0-alpha.1) and keeps it for 0.4.0-alpha.2 / 0.0.0', async (t) => {
  for (const [dshVersion, expectHostId] of [
    ['0.3.0', false],
    ['0.4.0-alpha.1', false],
    ['0.4.0-alpha.2', true],
    ['0.0.0', true],
  ]) {
    const ac = new AbortController()
    t.after(() => ac.abort())
    const { gateway, localGate } = createMergeGateway(ac.signal)
    const relay = createControllableRelay({
      handshakeInfo: { relayProtocol: 1, serverId: SERVER_ID, serverName: 'Server', dshVersion, fingerprints: {} },
    })
    const { handle } = install(gateway, relay)
    t.after(() => handle.uninstall())

    const ctrlStream = await gateway.wireStream.open('session/control', { args: {} }, undefined, undefined, ac.signal)
    const ctrlIter = ctrlStream[Symbol.asyncIterator]()
    t.after(() => ctrlIter.return?.())
    const firstCtrl = ctrlIter.next()
    await waitForStream(relay, 1)
    localGate.push({ type: 'baseline', value: { projections: {} } })
    await firstCtrl

    relay.streams[0].gate.push({
      type: 'baseline',
      value: {
        projections: {
          's-ctrl': {
            asOfSeq: 1,
            values: { workingDirectoryHost: { id: 'host-local', cwd: '/srv/ctrl' } },
          },
        },
      },
    })
    await ctrlIter.next()
    assert.deepEqual(
      handle.resolveRemoteFileScope('/srv/ctrl/chart.png'),
      expectHostId
        ? { serverId: SERVER_ID, sessionId: 's-ctrl', hostId: 'host-local' }
        : { serverId: SERVER_ID, sessionId: 's-ctrl' },
      `${dshVersion}: session/control projection`,
    )

    const followAc = new AbortController()
    t.after(() => followAc.abort())
    const followStream = await gateway.wireTap(
      'session/follow',
      { args: { request: { address: { kind: 'session', sessionId: toVirtual(SERVER_ID, 's-follow') } } } },
      undefined,
      undefined,
      followAc.signal,
      { signal: followAc.signal },
    )
    const followIter = followStream[Symbol.asyncIterator]()
    t.after(() => followIter.return?.())
    const firstFollow = followIter.next()
    await waitForStream(relay, 2)
    relay.streams[1].gate.push({
      type: 'snapshot',
      cursor: 1,
      records: [],
      hasMore: false,
      header: { id: 's-follow', cwd: '/srv/work' },
      projections: { asOfSeq: 1, values: { workingDirectoryHost: { id: 'ssh-exec', cwd: '/remote/work' } } },
    })
    await firstFollow

    assert.deepEqual(
      handle.resolveRemoteFileScope('/remote/work/pic.png'),
      expectHostId
        ? { serverId: SERVER_ID, sessionId: 's-follow', hostId: 'ssh-exec' }
        : { serverId: SERVER_ID, sessionId: 's-follow' },
      `${dshVersion}: session/follow execCwd match`,
    )
    assert.deepEqual(
      handle.resolveRemoteFileScope('/tmp/fallback.png'),
      expectHostId
        ? { serverId: SERVER_ID, sessionId: 's-follow', hostId: 'ssh-exec' }
        : { serverId: SERVER_ID, sessionId: 's-follow' },
      `${dshVersion}: active remote fallback`,
    )
  }
})

test('0.4.0-alpha.2 session/searchStream single-server merge: splits seen, streams incrementally, dedupes, falls back to unary search, degrades & aborts cleanly', async (t) => {
  assert.deepEqual(CLIENT_METHOD_FIELDS['session/searchStream'], [])
  assert.equal(REMOTE_READ_METHODS.has('session/searchStream'), true)
  assert.equal(isRemoteWrite('session/searchStream'), false)

  {
    const localGate = createGate()
    const gateway = new FakeTypertGateway()
    const origOpen = gateway.openWireStream.bind(gateway)
    gateway.openWireStream = async function (endpoint, payload, uplink, peer, sig, ctrl) {
      if (endpoint === 'session/searchStream') {
        gateway.streamCalls.push({ endpoint, payload, uplink, peer, signal: sig, control: ctrl })
        return localGate.iterable
      }
      return origOpen(endpoint, payload, uplink, peer, sig, ctrl)
    }
    const relay = createControllableRelay()
    const { handle } = install(gateway, relay)
    t.after(() => handle.uninstall())

    const stream = await gateway.wireStream.open(
      'session/searchStream',
      { args: { request: { query: 'auth', archived: 'include', seen: ['local-seen', toVirtual(SERVER_ID, 'rem-seen')] } } },
      undefined,
      undefined,
      undefined,
    )
    const iter = stream[Symbol.asyncIterator]()
    const firstPromise = iter.next()
    await waitForStream(relay, 1)

    assert.deepEqual(gateway.streamCalls[0].payload.args, {
      request: { query: 'auth', archived: 'include', seen: ['local-seen'] },
    })
    assert.deepEqual(relay.streams[0].args, {
      request: { query: 'auth', archived: 'include', seen: ['rem-seen'] },
    })

    relay.streams[0].gate.push({
      type: 'matches',
      items: [{ sessionId: 'r1', field: 'prompt', snippet: 'remote hit', highlights: [] }],
    })
    const first = await firstPromise
    assert.deepEqual(first.value, {
      type: 'matches',
      items: [{ sessionId: toVirtual(SERVER_ID, 'r1'), field: 'prompt', snippet: 'remote hit', highlights: [] }],
    })

    relay.streams[0].gate.push({
      type: 'matches',
      items: [{ sessionId: 'r1', field: 'response', snippet: 'dup', highlights: [] }],
    })
    relay.streams[0].gate.push({ type: 'done', hasMore: true, available: true, complete: false, progress: { state: 'indexing' } })
    relay.streams[0].gate.finish()

    localGate.push({
      type: 'matches',
      items: [{ sessionId: 'l1', field: 'title', snippet: 'local hit', highlights: [{ start: 0, end: 5 }] }],
    })
    localGate.push({ type: 'done', hasMore: false, available: true, complete: true })
    localGate.finish()

    const rest = []
    for await (const f of { [Symbol.asyncIterator]: () => iter }) rest.push(f)
    assert.deepEqual(rest, [
      { type: 'matches', items: [{ sessionId: 'l1', field: 'title', snippet: 'local hit', highlights: [{ start: 0, end: 5 }] }] },
      { type: 'done', hasMore: true, available: true, complete: false, progress: { state: 'indexing' } },
    ])
  }

  {
    const localWsGate = createGate()
    const gateway = new FakeTypertGateway({
      stream: {
        'session/searchStream': [
          { type: 'matches', items: [{ sessionId: 'l1', field: 'title', snippet: 'loc', highlights: [] }] },
          { type: 'done', hasMore: false, available: true, complete: true },
        ],
      },
    })
    const origOpen = gateway.openWireStream.bind(gateway)
    gateway.openWireStream = async function (endpoint, payload, uplink, peer, sig, ctrl) {
      if (endpoint === 'workspace/follow') return localWsGate.iterable
      return origOpen(endpoint, payload, uplink, peer, sig, ctrl)
    }
    const relay = createControllableRelay()
    const origRelayOpen = relay.openStream.bind(relay)
    const wsSnapshots = []
    relay.openStream = function (ns, method, args, sig) {
      if (ns === 'session' && method === 'searchStream') {
        return (async function* () {
          throw new RelayError('forbidden-method', 'old relay', 403)
        })()
      }
      const stream = origRelayOpen(ns, method, args, sig)
      if (ns === 'workspace' && method === 'follow') wsSnapshots.push(relay.streams[relay.streams.length - 1])
      return stream
    }
    relay.invoke = async (ns, method, args, sig) => {
      relay.invokes.push({ namespace: ns, method, args, signal: sig })
      return {
        items: [
          { sessionId: 'r-seen', title: 'Seen', snippet: 'skip' },
          { sessionId: 'r-active', title: 'Legacy Active', snippet: 'found' },
          { sessionId: 'r-arch-1', title: 'Archived One', snippet: 'found old 1' },
          { sessionId: 'r-arch-2', title: 'Archived Two', snippet: 'found old 2' },
        ],
        hasMore: true,
      }
    }
    const { handle } = install(gateway, relay)
    t.after(() => handle.uninstall())

    const wsStream = await gateway.wireStream.open('workspace/follow', { args: {} }, undefined, undefined, undefined)
    const wsIter = wsStream[Symbol.asyncIterator]()
    const wsFirst = wsIter.next()
    await waitForStream(relay, 1)
    localWsGate.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
    await wsFirst
    wsSnapshots[0].gate.push({
      type: 'baseline',
      value: { items: [], archivedSessionIds: ['r-arch-1'], pinnedSessionIds: [] },
    })
    wsSnapshots[0].gate.push({ type: 'archived', archivedSessionIds: ['r-arch-1', 'r-arch-2'] })
    await wsIter.next()
    await wsIter.next()

    const defaultFrames = []
    for await (const f of await gateway.wireStream.open(
      'session/searchStream',
      { args: { request: { query: 'found', seen: [toVirtual(SERVER_ID, 'r-seen')] } } },
      undefined,
      undefined,
      undefined,
    )) {
      defaultFrames.push(f)
    }
    assert.equal(relay.invokes.length, 1)
    assert.deepEqual(relay.invokes[0].args, { request: { query: 'found' } })
    const defaultRemoteIds = defaultFrames
      .filter((f) => f.type === 'matches')
      .flatMap((f) => f.items)
      .filter((item) => item.sessionId.startsWith(`zr~${SERVER_ID}~`))
    assert.deepEqual(defaultRemoteIds, [
      { sessionId: toVirtual(SERVER_ID, 'r-active'), title: 'Legacy Active', snippet: 'found', field: 'response', highlights: [] },
    ])
    assert.deepEqual(defaultFrames[defaultFrames.length - 1], { type: 'done', hasMore: true, available: true, complete: true })
    assert.equal(wsSnapshots.length, 1, 'live workspace/follow archived cache avoids opening extra workspace/follow streams')

    const includeFrames = []
    for await (const f of await gateway.wireStream.open(
      'session/searchStream',
      { args: { request: { query: 'found', archived: 'include', seen: [toVirtual(SERVER_ID, 'r-seen')] } } },
      undefined,
      undefined,
      undefined,
    )) {
      includeFrames.push(f)
    }
    const includeRemoteIds = includeFrames
      .filter((f) => f.type === 'matches')
      .flatMap((f) => f.items.map((item) => item.sessionId))
      .filter((id) => id.startsWith(`zr~${SERVER_ID}~`))
    assert.deepEqual(includeRemoteIds, [
      toVirtual(SERVER_ID, 'r-active'),
      toVirtual(SERVER_ID, 'r-arch-1'),
      toVirtual(SERVER_ID, 'r-arch-2'),
    ])

    const onlyFrames = []
    for await (const f of await gateway.wireStream.open(
      'session/searchStream',
      { args: { request: { query: 'found', archived: 'only' } } },
      undefined,
      undefined,
      undefined,
    )) {
      onlyFrames.push(f)
    }
    const onlyRemoteIds = onlyFrames
      .filter((f) => f.type === 'matches')
      .flatMap((f) => f.items.map((item) => item.sessionId))
      .filter((id) => id.startsWith(`zr~${SERVER_ID}~`))
    assert.deepEqual(onlyRemoteIds, [toVirtual(SERVER_ID, 'r-arch-1'), toVirtual(SERVER_ID, 'r-arch-2')])
    await wsIter.return()
  }

  {
    const gateway = new FakeTypertGateway({
      stream: {
        'session/searchStream': [
          { type: 'done', hasMore: false, available: true, complete: true },
        ],
      },
    })
    const relay = createFakeRelay()
    let snapshotStreamsOpened = 0
    let snapshotAborted = false
    relay.openStream = (ns, method, _args, sig) => {
      if (ns === 'session' && method === 'searchStream') {
        return (async function* () {
          throw new RelayError('forbidden-method', 'old relay', 403)
        })()
      }
      if (ns === 'workspace' && method === 'follow') {
        snapshotStreamsOpened += 1
        sig?.addEventListener('abort', () => { snapshotAborted = true }, { once: true })
        return (async function* () {
          yield { type: 'baseline', value: { items: [], archivedSessionIds: ['r-arch'], pinnedSessionIds: [] } }
          await new Promise(() => {})
        })()
      }
      return (async function* () {})()
    }
    relay.invokeValue = {
      items: [
        { sessionId: 'r-active', title: 'Active', snippet: 'hit' },
        { sessionId: 'r-arch', title: 'Archived', snippet: 'hit' },
      ],
      hasMore: false,
    }
    const { handle } = install(gateway, relay)
    t.after(() => handle.uninstall())

    const onlyFrames = []
    for await (const f of await gateway.wireStream.open(
      'session/searchStream',
      { args: { request: { query: 'hit', archived: 'only' } } },
      undefined,
      undefined,
      undefined,
    )) {
      onlyFrames.push(f)
    }
    assert.deepEqual(
      onlyFrames.filter((f) => f.type === 'matches').flatMap((f) => f.items.map((i) => i.sessionId)),
      [toVirtual(SERVER_ID, 'r-arch')],
    )
    assert.equal(snapshotStreamsOpened, 1)
    assert.equal(snapshotAborted, true, 'on-demand workspace/follow snapshot stream aborts right after baseline')

    const excludeFrames = []
    for await (const f of await gateway.wireStream.open(
      'session/searchStream',
      { args: { request: { query: 'hit', archived: 'exclude' } } },
      undefined,
      undefined,
      undefined,
    )) {
      excludeFrames.push(f)
    }
    assert.deepEqual(
      excludeFrames.filter((f) => f.type === 'matches').flatMap((f) => f.items.map((i) => i.sessionId)),
      [toVirtual(SERVER_ID, 'r-active')],
    )
    assert.equal(snapshotStreamsOpened, 2)

    const includeFrames = []
    for await (const f of await gateway.wireStream.open(
      'session/searchStream',
      { args: { request: { query: 'hit', archived: 'include' } } },
      undefined,
      undefined,
      undefined,
    )) {
      includeFrames.push(f)
    }
    assert.deepEqual(
      includeFrames.filter((f) => f.type === 'matches').flatMap((f) => f.items.map((i) => i.sessionId)),
      [toVirtual(SERVER_ID, 'r-active'), toVirtual(SERVER_ID, 'r-arch')],
    )
    assert.equal(snapshotStreamsOpened, 2, 'archived:include does not open workspace/follow snapshot')
  }

  {
    const gateway = new FakeTypertGateway({
      stream: {
        'session/searchStream': [
          { type: 'matches', items: [{ sessionId: 'l1', field: 'title', snippet: 'loc', highlights: [] }] },
          { type: 'done', hasMore: false, available: true, complete: true },
        ],
      },
    })
    const relay = createFakeRelay()
    relay.streamThrow = new RelayError('offline', 'down', 503)
    const { handle } = install(gateway, relay)
    t.after(() => handle.uninstall())

    const frames = []
    for await (const f of await gateway.wireStream.open(
      'session/searchStream',
      { args: { request: { query: 'q' } } },
      undefined,
      undefined,
      undefined,
    )) {
      frames.push(f)
    }
    assert.deepEqual(frames, [
      { type: 'matches', items: [{ sessionId: 'l1', field: 'title', snippet: 'loc', highlights: [] }] },
      { type: 'done', hasMore: false, available: true, complete: true },
    ])
    assert.equal(handle.diagnostics().recentFailures.some((f) => f.endpoint === 'session/searchStream' && f.code === 'offline'), true)
  }

  {
    const localGate = createGate()
    const gateway = new FakeTypertGateway()
    const origOpen = gateway.openWireStream.bind(gateway)
    gateway.openWireStream = async function (endpoint, payload, uplink, peer, sig, ctrl) {
      if (endpoint === 'session/searchStream') return localGate.iterable
      return origOpen(endpoint, payload, uplink, peer, sig, ctrl)
    }
    const relay = createControllableRelay()
    const { handle } = install(gateway, relay)
    t.after(() => handle.uninstall())

    const stream = await gateway.wireStream.open(
      'session/searchStream',
      { args: { request: { query: 'boom' } } },
      undefined,
      undefined,
      undefined,
    )
    const iter = stream[Symbol.asyncIterator]()
    const pendingErr = iter.next()
    await waitForStream(relay, 1)
    localGate.throwNow(new Error('local-search-boom'))
    await assert.rejects(() => pendingErr, /local-search-boom/)
    assert.equal(relay.streams[0].aborted, true, 'local failure aborts in-flight remote stream')
  }

  {
    let localAborted = false
    let localCleaned = false
    let currentLocalGate = createGate()
    const makeTrackedLocal = (gate, sig) => {
      localAborted = false
      localCleaned = false
      sig?.addEventListener('abort', () => { localAborted = true }, { once: true })
      return {
        [Symbol.asyncIterator]() {
          const inner = gate.iterable[Symbol.asyncIterator]()
          return {
            next: () => inner.next(),
            return: () => {
              localCleaned = true
              return inner.return()
            },
          }
        },
      }
    }
    const gateway = new FakeTypertGateway()
    const origOpen = gateway.openWireStream.bind(gateway)
    gateway.openWireStream = async function (endpoint, payload, uplink, peer, sig, ctrl) {
      if (endpoint === 'session/searchStream') return makeTrackedLocal(currentLocalGate, sig)
      return origOpen(endpoint, payload, uplink, peer, sig, ctrl)
    }
    const relay = createControllableRelay()
    const { handle } = install(gateway, relay)
    t.after(() => handle.uninstall())

    const ac = new AbortController()
    const stream = await gateway.wireStream.open(
      'session/searchStream',
      { args: { request: { query: 'abort-me' } } },
      undefined,
      undefined,
      ac.signal,
    )
    const iter = stream[Symbol.asyncIterator]()
    const nextPromise = iter.next()
    await waitForStream(relay, 1)
    ac.abort()
    const res = await nextPromise
    assert.equal(res.done, true)
    assert.equal(relay.streams[0].aborted, true)
    assert.equal(localAborted, true)

    currentLocalGate = createGate()
    const stream2 = await gateway.wireStream.open(
      'session/searchStream',
      { args: { request: { query: 'break-early' } } },
      undefined,
      undefined,
      undefined,
    )
    const iter2 = stream2[Symbol.asyncIterator]()
    const pending2 = iter2.next()
    await waitForStream(relay, 2)
    relay.streams[1].gate.push({
      type: 'matches',
      items: [{ sessionId: 'early-1', field: 'title', snippet: 'hi', highlights: [] }],
    })
    assert.equal((await pending2).done, false)
    await iter2.return()
    assert.equal(relay.streams[1].aborted, true, 'early return aborts remote stream')
    assert.equal(localAborted, true, 'early return aborts local stream signal')
    assert.equal(localCleaned, true, 'early return closes local stream iterator')

    currentLocalGate = createGate()
    const acBuffered = new AbortController()
    const stream3 = await gateway.wireStream.open(
      'session/searchStream',
      { args: { request: { query: 'buffered-abort' } } },
      undefined,
      undefined,
      acBuffered.signal,
    )
    const iter3 = stream3[Symbol.asyncIterator]()
    const firstBuffered = iter3.next()
    await waitForStream(relay, 3)
    relay.streams[2].gate.push({
      type: 'matches',
      items: [{ sessionId: 'b1', field: 'title', snippet: 'first', highlights: [] }],
    })
    assert.equal((await firstBuffered).done, false)
    relay.streams[2].gate.push({
      type: 'matches',
      items: [{ sessionId: 'b2', field: 'title', snippet: 'queued-1', highlights: [] }],
    })
    relay.streams[2].gate.push({
      type: 'matches',
      items: [{ sessionId: 'b3', field: 'title', snippet: 'queued-2', highlights: [] }],
    })
    currentLocalGate.push({
      type: 'matches',
      items: [{ sessionId: 'l-queued', field: 'title', snippet: 'local-queued', highlights: [] }],
    })
    await new Promise((r) => setTimeout(r, 15))
    acBuffered.abort()
    const afterAbort = await iter3.next()
    assert.deepEqual(afterAbort, { done: true, value: undefined }, 'abort yields zero stale buffered frames')
    assert.equal(relay.streams[2].aborted, true)
    assert.equal(localAborted, true)
  }
})

test('0.4.0-alpha.2 session/searchStream: invalidates archived cache when workspace/follow ends while online, and keeps cache across concurrent streams until the last closes', async (t) => {
  let serverArchived = []
  let wsOpenCount = 0
  const localWsGates = [createGate(), createGate(), createGate()]
  let localWsIdx = 0
  const gateway = new FakeTypertGateway({
    stream: {
      'session/searchStream': [
        { type: 'done', hasMore: false, available: true, complete: true },
      ],
    },
  })
  const origOpen = gateway.openWireStream.bind(gateway)
  gateway.openWireStream = async function (endpoint, payload, uplink, peer, sig, ctrl) {
    if (endpoint === 'workspace/follow') return localWsGates[localWsIdx++].iterable
    return origOpen(endpoint, payload, uplink, peer, sig, ctrl)
  }

  const relay = createControllableRelay()
  const origRelayOpen = relay.openStream.bind(relay)
  const openedWsStreams = []
  let onDemandSnapshots = false
  relay.openStream = function (ns, method, args, sig) {
    if (ns === 'session' && method === 'searchStream') {
      return (async function* () {
        throw new RelayError('forbidden-method', 'old relay', 403)
      })()
    }
    if (ns === 'workspace' && method === 'follow') {
      wsOpenCount += 1
      if (onDemandSnapshots) {
        const snapshotIds = [...serverArchived]
        return (async function* () {
          yield { type: 'baseline', value: { items: [], archivedSessionIds: snapshotIds, pinnedSessionIds: [] } }
          await new Promise((resolve) => {
            if (sig?.aborted) resolve()
            else sig?.addEventListener('abort', resolve, { once: true })
          })
        })()
      }
      const stream = origRelayOpen(ns, method, args, sig)
      openedWsStreams.push(relay.streams[relay.streams.length - 1])
      return stream
    }
    return origRelayOpen(ns, method, args, sig)
  }
  relay.invoke = async (ns, method, args, sig) => {
    relay.invokes.push({ namespace: ns, method, args, signal: sig })
    return {
      items: [
        { sessionId: 'A', title: 'Session A', snippet: 'hit' },
        { sessionId: 'B', title: 'Session B', snippet: 'hit' },
      ],
      hasMore: false,
    }
  }
  const { handle } = install(gateway, relay)
  t.after(() => handle.uninstall())

  const searchRemoteIds = async (archived) => {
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
      .filter((id) => id.startsWith(`zr~${SERVER_ID}~`))
  }

  const wsStream = await gateway.wireStream.open('workspace/follow', { args: {} }, undefined, undefined, undefined)
  const wsIter = wsStream[Symbol.asyncIterator]()
  const wsFirst = wsIter.next()
  await waitForStream(relay, 1)
  localWsGates[0].push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
  await wsFirst
  openedWsStreams[0].gate.push({
    type: 'baseline',
    value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] },
  })
  await wsIter.next()
  assert.equal(wsOpenCount, 1)

  assert.deepEqual(await searchRemoteIds('only'), [])
  assert.equal(wsOpenCount, 1, 'live workspace/follow keeps cache warm')

  await wsIter.return()
  assert.equal(relay.state, 'online')

  serverArchived = ['B']
  onDemandSnapshots = true
  assert.deepEqual(await searchRemoteIds('only'), [toVirtual(SERVER_ID, 'B')])
  assert.equal(wsOpenCount, 2, 'closing sole workspace/follow invalidates archived cache immediately')
  assert.deepEqual(await searchRemoteIds('exclude'), [toVirtual(SERVER_ID, 'A')])
  assert.equal(wsOpenCount, 3)

  onDemandSnapshots = false
  const wsAc1 = new AbortController()
  const ws1 = await gateway.wireStream.open('workspace/follow', { args: {} }, undefined, undefined, wsAc1.signal)
  const wsIter1 = ws1[Symbol.asyncIterator]()
  const p1 = wsIter1.next()
  await waitFor(() => openedWsStreams.length >= 2, { timeoutMs: 2000, intervalMs: 5 })
  localWsGates[1].push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
  await p1
  openedWsStreams[1].gate.push({
    type: 'baseline',
    value: { items: [], archivedSessionIds: ['B'], pinnedSessionIds: [] },
  })
  await wsIter1.next()

  const wsAc2 = new AbortController()
  const ws2 = await gateway.wireStream.open('workspace/follow', { args: {} }, undefined, undefined, wsAc2.signal)
  const wsIter2 = ws2[Symbol.asyncIterator]()
  const p2 = wsIter2.next()
  await waitFor(() => openedWsStreams.length >= 3, { timeoutMs: 2000, intervalMs: 5 })
  localWsGates[2].push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
  await p2
  openedWsStreams[2].gate.push({
    type: 'baseline',
    value: { items: [], archivedSessionIds: ['B'], pinnedSessionIds: [] },
  })
  await wsIter2.next()

  const openBeforeFirstClose = wsOpenCount
  await wsIter1.return()
  assert.deepEqual(await searchRemoteIds('only'), [toVirtual(SERVER_ID, 'B')])
  assert.equal(wsOpenCount, openBeforeFirstClose, 'second concurrent workspace/follow keeps cache alive')

  wsAc2.abort()
  serverArchived = ['A']
  onDemandSnapshots = true
  assert.deepEqual(await searchRemoteIds('only'), [toVirtual(SERVER_ID, 'A')])
  assert.equal(wsOpenCount, openBeforeFirstClose + 1, 'aborting last workspace/follow invalidates cache synchronously')
  await wsIter2.return()
})

test('workspace/deleteSession routes remote delete, virtualizes deletedSessionIds, invalidates cache, and refuses offline', async () => {
  assert.deepEqual(CLIENT_METHOD_FIELDS['workspace/deleteSession'], ['request.sessionId'])
  assert.equal(isRemoteWrite('workspace/deleteSession'), true)

  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  const historyCache = createSessionHistoryCache()
  const deletedFamilies = []
  const origDeleteFamily = historyCache.deleteSessionFamily.bind(historyCache)
  historyCache.deleteSessionFamily = (serverId, sessionId) => {
    deletedFamilies.push([serverId, sessionId])
    return origDeleteFamily(serverId, sessionId)
  }

  const handle = installIntercept({
    raw: gateway,
    relay,
    getServerId: () => SERVER_ID,
    historyCache,
    lang: 'zh',
  })
  relay.invokes.length = 0
  const mainVirtual = toVirtual(SERVER_ID, 's-main')
  const childVirtual = toVirtual(SERVER_ID, 's-child')
  const sidechatVirtual = toVirtual(SERVER_ID, 's-sidechat')

  // Seed history cache with a page for the main session so we observe real eviction.
  relay.invokeValue = {
    records: [{ type: 'event', event: { type: 'user/message', seq: 1, time: 1700000000000, data: { text: 'seed' } } }],
    hasMore: false,
    cursor: 10,
  }
  const seeded = await gateway.rpcBridge(
    'session/events',
    { args: { request: { address: { kind: 'session', sessionId: mainVirtual }, beforeSeq: 2, throughSeq: 10, maxMessages: 20 } } },
    undefined,
    undefined,
  )
  assert.equal(seeded.ok, true)
  assert.equal(handle.historyCacheStats().pageCount, 1)

  // Remote delete restores request.sessionId, virtualizes deletedSessionIds, and invalidates all deleted IDs.
  relay.invokeValue = { deletedSessionIds: ['s-main', 's-child', 's-sidechat'] }
  const res = await gateway.rpcBridge(
    'workspace/deleteSession',
    { args: { request: { sessionId: mainVirtual } } },
    undefined,
    undefined,
  )
  assert.deepEqual(res, {
    ok: true,
    value: { deletedSessionIds: [mainVirtual, childVirtual, sidechatVirtual] },
  })
  const lastInvoke = relay.invokes.at(-1)
  assert.equal(lastInvoke.namespace, 'workspace')
  assert.equal(lastInvoke.method, 'deleteSession')
  assert.deepEqual(lastInvoke.args, { request: { sessionId: 's-main' } })
  assert.deepEqual(deletedFamilies, [
    [SERVER_ID, 's-main'],
    [SERVER_ID, 's-child'],
    [SERVER_ID, 's-sidechat'],
  ])
  assert.equal(handle.historyCacheStats().pageCount, 0, 'deleted remote session page must be evicted from historyCache')

  // Fallback to targetIds when remote returns empty deletedSessionIds.
  deletedFamilies.length = 0
  relay.invokeValue = { deletedSessionIds: [] }
  const fallbackRes = await gateway.rpcBridge(
    'workspace/deleteSession',
    { args: { request: { sessionId: mainVirtual } } },
    undefined,
    undefined,
  )
  assert.deepEqual(fallbackRes, { ok: true, value: { deletedSessionIds: [] } })
  assert.deepEqual(deletedFamilies, [[SERVER_ID, 's-main']])

  // Offline remote peer returns remote-offline (never falls back to local host / session/not-found).
  relay.transition('offline')
  const invokesBeforeOffline = relay.invokes.length
  const localCallsBeforeOffline = gateway.rpcCalls.length
  const offlineRes = await gateway.rpcBridge(
    'workspace/deleteSession',
    { args: { request: { sessionId: mainVirtual } } },
    undefined,
    undefined,
  )
  assert.equal(offlineRes.ok, false)
  assert.equal(offlineRes.error.code, 'remote-offline')
  assert.equal(relay.invokes.length, invokesBeforeOffline)
  assert.equal(gateway.rpcCalls.length, localCallsBeforeOffline)

  // Local session delete passes through to local gateway and cleans local parent+child session dir state.
  // Use a dedicated gateway with controllable workspace/follow stream so isDisjointRemotePath flips false -> true
  // ONLY when local workspace/deleteSession removes local-main & local-child from localSessionDirsById.
  handle.uninstall()
  const localAc = new AbortController()
  const localGw = new FakeTypertGateway({
    rpc: {
      'session/list': {
        ok: true,
        value: {
          items: [
            { sessionId: 'local-main', cwd: '/tmp/local-del-parent' },
            { sessionId: 'local-child', origin: 'subagent', parentSessionId: 'local-main', cwd: '/tmp/local-del-child' },
          ],
        },
      },
      'workspace/deleteSession': {
        ok: true,
        value: { deletedSessionIds: ['local-main', 'local-child'] },
      },
    },
  })
  const localWsGate = createGate(localAc.signal)
  localGw.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
    localGw.streamCalls.push({ endpoint, payload, uplink, peer, signal: legSignal, control })
    return localWsGate.iterable
  }
  const localRelay = createControllableRelay({
    invokeValues: { 'session/list': { items: [] } },
  })
  const localHandle = installIntercept({
    raw: localGw,
    relay: localRelay,
    getServerId: () => SERVER_ID,
    historyCache: false,
    lang: 'zh',
  })
  try {
    const wsFollow = await localGw.wireStream.open('workspace/follow', { args: {} }, undefined, undefined, localAc.signal)
    const wsFollowIt = wsFollow[Symbol.asyncIterator]()
    const wsDrain = (async () => { for await (const _f of { [Symbol.asyncIterator]: () => wsFollowIt }) {} })()
    localWsGate.push({ type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } })
    await waitFor(() => localRelay.streams.some((s) => s.namespace === 'workspace' && s.method === 'follow'))
    const remoteWs = localRelay.streams.find((s) => s.namespace === 'workspace' && s.method === 'follow')
    remoteWs.gate.push({
      type: 'baseline',
      value: {
        items: [
          { workspaceId: 'rw-parent', title: 'P', path: '/tmp/local-del-parent', sessionIds: [] },
          { workspaceId: 'rw-child', title: 'C', path: '/tmp/local-del-child', sessionIds: [] },
        ],
        archivedSessionIds: [],
        pinnedSessionIds: [],
      },
    })
    await waitFor(() => localHandle.isDisjointRemotePath('/tmp/local-del-parent/a.txt') === true)

    await localGw.rpcBridge('session/list', { args: {} }, undefined, undefined)
    assert.equal(localHandle.isDisjointRemotePath('/tmp/local-del-parent/a.txt'), false, 'seeded local parent cwd must be tracked before delete')
    assert.equal(localHandle.isDisjointRemotePath('/tmp/local-del-child/a.txt'), false, 'seeded local child cwd must be tracked before delete')

    const invokesBeforeLocalDelete = localRelay.invokes.length
    const localRes = await localGw.rpcBridge(
      'workspace/deleteSession',
      { args: { request: { sessionId: 'local-main' } } },
      undefined,
      undefined,
    )
    assert.equal(localRes.ok, true)
    assert.equal(localGw.rpcCalls.at(-1).endpoint, 'workspace/deleteSession')
    assert.equal(localRelay.invokes.length, invokesBeforeLocalDelete)
    assert.equal(localHandle.isDisjointRemotePath('/tmp/local-del-parent/a.txt'), true, 'local workspace/deleteSession must remove local parent cwd tracking')
    assert.equal(localHandle.isDisjointRemotePath('/tmp/local-del-child/a.txt'), true, 'local workspace/deleteSession must remove local child cwd tracking')

    localAc.abort()
    await Promise.allSettled([wsDrain])
  } finally {
    localAc.abort()
    localHandle.uninstall()
  }
})

test('workspace/deleteSession remote purge blocks in-flight session/list, session/events, and session/follow backfills while preserving ordinary forks and other servers', async () => {
  const SERVER_B = '9911aabb'
  const gateway = new FakeTypertGateway({
    rpc: { 'session/list': { ok: true, value: { items: [] } } },
  })
  const relayA = createFakeRelay()
  const relayB = createFakeRelay()
  relayB.handshakeInfo = { relayProtocol: 1, serverId: SERVER_B, serverName: 'Server B', dshVersion: '0.0.0', fingerprints: {} }
  const historyCache = createSessionHistoryCache()

  const poolEntries = [
    { entryId: 'e-a', serverId: SERVER_ID, displayName: 'Server A', client: relayA },
    { entryId: 'e-b', serverId: SERVER_B, displayName: 'Server B', client: relayB },
  ]
  const pool = {
    entries: () => poolEntries,
    getByServerId: (sid) => poolEntries.find((e) => e.serverId === sid),
  }
  const handle = installIntercept({
    raw: gateway,
    pool,
    historyCache,
    lang: 'zh',
  })
  try {
    const mainV = toVirtual(SERVER_ID, 's-main')
    const sideV = toVirtual(SERVER_ID, 's-sidechat')
    const forkV = toVirtual(SERVER_ID, 's-fork')
    const otherMainV = toVirtual(SERVER_B, 's-main')

    // Seed remoteSessionCwds for main, child, sidechat, ordinary fork (server A), and s-main on server B.
    relayA.invokeValues['session/list'] = {
      items: [
        { sessionId: 's-main', cwd: '/srvA/main' },
        { sessionId: 's-child', origin: 'subagent', parentSessionId: 's-main', cwd: '/srvA/child' },
        { sessionId: 's-sidechat', origin: 'side', parentSessionId: 's-main', cwd: '/srvA/sidechat' },
        { sessionId: 's-fork', parentSessionId: 's-main', cwd: '/srvA/fork' },
      ],
    }
    relayB.invokeValues['session/list'] = {
      items: [{ sessionId: 's-main', cwd: '/srvB/main' }],
    }
    await gateway.rpcBridge('session/list', { args: {} }, undefined, undefined)
    assert.equal(handle.resolveRemoteFileScope('/srvA/main/a.txt')?.serverId, SERVER_ID)
    assert.equal(handle.resolveRemoteFileScope('/srvA/child/a.txt')?.serverId, SERVER_ID)
    assert.equal(handle.resolveRemoteFileScope('/srvA/sidechat/a.txt')?.serverId, SERVER_ID)
    assert.equal(handle.resolveRemoteFileScope('/srvA/fork/a.txt')?.serverId, SERVER_ID)
    assert.equal(handle.resolveRemoteFileScope('/srvB/main/a.txt')?.serverId, SERVER_B)

    // Stage deferred in-flight session/list, session/events, and session/follow for s-sidechat.
    let resolveList
    let resolveEvents
    const origInvokeA = relayA.invoke.bind(relayA)
    relayA.invoke = async (ns, method, args, sig) => {
      if (ns === 'session' && method === 'list') {
        return new Promise((resolve) => { resolveList = resolve })
      }
      if (ns === 'session' && method === 'events') {
        return new Promise((resolve) => { resolveEvents = resolve })
      }
      return origInvokeA(ns, method, args, sig)
    }
    let followAborted = false
    let releaseFollowSnapshot
    relayA.openStream = (ns, method, _args, sig) => {
      if (ns === 'session' && method === 'follow') {
        sig?.addEventListener('abort', () => { followAborted = true }, { once: true })
        return (async function* () {
          await new Promise((resolve) => {
            releaseFollowSnapshot = resolve
            sig?.addEventListener('abort', resolve, { once: true })
          })
          yield {
            type: 'snapshot',
            header: { id: 's-sidechat', origin: 'side', parentSessionId: 's-main', cwd: '/srvA/sidechat' },
            records: [{ type: 'event', event: { type: 'user/message', seq: 1, time: 1700000000000, data: { text: 'late' } } }],
            cursor: 1,
            hasMore: false,
          }
        })()
      }
      return (async function* () {})()
    }

    const inFlightList = gateway.rpcBridge('session/list', { args: {} }, undefined, undefined)
    const inFlightEvents = gateway.rpcBridge(
      'session/events',
      { args: { request: { address: { kind: 'session', sessionId: mainV }, beforeSeq: 2, throughSeq: 10, maxMessages: 20 } } },
      undefined,
      undefined,
    )
    const followStream = await gateway.wireStream.open(
      'session/follow',
      { args: { request: { address: { kind: 'session', sessionId: sideV } } } },
      undefined,
      undefined,
      undefined,
    )
    const followDrain = drained(followStream)
    await waitFor(() => resolveList !== undefined && resolveEvents !== undefined && releaseFollowSnapshot !== undefined)

    // Complete remote delete while list, events, and sidechat follow are all in flight.
    relayA.invokeValues['workspace/deleteSession'] = { deletedSessionIds: ['s-main', 's-child', 's-sidechat'] }
    const delRes = await gateway.rpcBridge(
      'workspace/deleteSession',
      { args: { request: { sessionId: mainV } } },
      undefined,
      undefined,
    )
    assert.equal(delRes.ok, true)
    assert.equal(followAborted, true, 'in-flight sidechat session/follow must be aborted on parent delete')

    // Now release all late responses.
    releaseFollowSnapshot()
    resolveEvents({
      records: [{ type: 'event', event: { type: 'user/message', seq: 1, time: 1700000000000, data: { text: 'late-page' } } }],
      hasMore: false,
      cursor: 10,
    })
    resolveList({
      items: [
        { sessionId: 's-main', cwd: '/srvA/main' },
        { sessionId: 's-child', origin: 'subagent', parentSessionId: 's-main', cwd: '/srvA/child' },
        { sessionId: 's-sidechat', origin: 'side', parentSessionId: 's-main', cwd: '/srvA/sidechat' },
        { sessionId: 's-fork', parentSessionId: 's-main', cwd: '/srvA/fork' },
      ],
    })

    const [listRes, , followFrames] = await Promise.all([inFlightList, inFlightEvents, followDrain])
    assert.equal(followFrames.length, 0, 'aborted/purged sidechat follow must not emit late snapshot')
    assert.equal(handle.historyCacheStats().pageCount, 0, 'in-flight session/events must not write back to historyCache after delete')
    assert.equal(handle.historyCacheStats().snapshotCount, 0, 'late follow snapshot must not write back to historyCache after delete')

    const listedIds = listRes.value.items.map((item) => item.sessionId)
    assert.equal(listedIds.includes(mainV), false, 'late session/list must filter deleted main')
    assert.equal(listedIds.includes(toVirtual(SERVER_ID, 's-child')), false, 'late session/list must filter deleted child')
    assert.equal(listedIds.includes(sideV), false, 'late session/list must filter deleted sidechat')
    assert.equal(listedIds.includes(forkV), true, 'ordinary fork must be preserved')
    assert.equal(listedIds.includes(otherMainV), true, 'other server session with same raw id must be preserved')

    // Verify remoteSessionCwds cleanup is server-isolated and preserves ordinary fork.
    assert.equal(handle.resolveRemoteFileScope('/srvA/main/a.txt'), undefined)
    assert.equal(handle.resolveRemoteFileScope('/srvA/child/a.txt'), undefined)
    assert.equal(handle.resolveRemoteFileScope('/srvA/sidechat/a.txt'), undefined)
    assert.equal(handle.resolveRemoteFileScope('/srvA/fork/a.txt')?.serverId, SERVER_ID)
    assert.equal(handle.resolveRemoteFileScope('/srvB/main/a.txt')?.serverId, SERVER_B)
  } finally {
    handle.uninstall()
  }
})

test('workspace/deleteSession on retained workspace clears merger sessionHome, updates inventory, and emits virtualized api-session/removed in single-relay and pool modes', async () => {
  // rewriteRemoteEventFrame must virtualize single-arg api-session/removed and reject malformed shapes.
  assert.deepEqual(
    rewriteRemoteEventFrame({ type: 'emit', event: 'api-session/removed', args: ['s1'] }, SERVER_ID),
    { type: 'emit', event: 'api-session/removed', args: [toVirtual(SERVER_ID, 's1')] },
  )
  assert.equal(rewriteRemoteEventFrame({ type: 'emit', event: 'api-session/removed', args: [''] }, SERVER_ID), null)
  assert.equal(rewriteRemoteEventFrame({ type: 'emit', event: 'api-session/removed', args: ['s1', 'extra'] }, SERVER_ID), null)

  for (const mode of ['single', 'pool']) {
    for (const order of ['rpc-first', 'upsert-first']) {
      const ac = new AbortController()
      const gateway = new FakeTypertGateway()
      const localWsGate = createGate(ac.signal)
      const localEvGate = createGate(ac.signal)
      gateway.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
        gateway.streamCalls.push({ endpoint, payload, uplink, peer, signal: legSignal, control })
        return endpoint === '$events' ? localEvGate.iterable : localWsGate.iterable
      }
      const relay = createControllableRelay({
        invokeValues: {
          'workspace/deleteSession': { deletedSessionIds: ['s1', 's1-side'] },
          'session/list': { items: [] },
        },
      })
      const inventoryHistory = []
      const createSessionInventorySlot = () => ({
        replace: (ids) => { inventoryHistory.push([...ids].sort()) },
        dispose: () => {},
      })
      const poolEntries = [{ entryId: 'e1', serverId: SERVER_ID, displayName: 'Srv', client: relay }]
      const handle = installIntercept({
        raw: gateway,
        ...(mode === 'pool'
          ? { pool: { entries: () => poolEntries, getByServerId: (sid) => poolEntries.find((e) => e.serverId === sid) } }
          : { relay, getServerId: () => SERVER_ID }),
        createSessionInventorySlot,
        historyCache: false,
      })
      try {
        const wsStream = await gateway.wireStream.open('workspace/follow', { args: {} }, undefined, undefined, ac.signal)
        const evStream = await gateway.wireStream.open('$events', { args: {} }, undefined, undefined, ac.signal)
        const wsIt = wsStream[Symbol.asyncIterator]()
        const evIt = evStream[Symbol.asyncIterator]()

        const wsFrames = []
        const evFrames = []
        const pumpWs = (async () => { for await (const f of { [Symbol.asyncIterator]: () => wsIt }) wsFrames.push(f) })()
        const pumpEv = (async () => { for await (const f of { [Symbol.asyncIterator]: () => evIt }) evFrames.push(f) })()

        localWsGate.push({
          type: 'baseline',
          value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] },
        })
        localEvGate.push({ type: 'ready' })
        await waitFor(() => relay.streams.some((s) => s.namespace === 'workspace' && s.method === 'follow'))
        const remoteWs = relay.streams.find((s) => s.namespace === 'workspace' && s.method === 'follow')
        remoteWs.gate.push({
          type: 'baseline',
          value: {
            items: [remoteWorkspace('w-1', '保留工作区', ['s1', 's2'])],
            archivedSessionIds: [],
            pinnedSessionIds: [],
          },
        })
        await waitFor(() => wsFrames.some((f) => f.type === 'upsert' && f.workspace?.sessionIds?.length === 2))
        assert.deepEqual(inventoryHistory.at(-1), ['s1', 's2'], `${mode}/${order}: initial inventory`)

        const deleteTarget = toVirtual(SERVER_ID, 's1')
        if (order === 'upsert-first') {
          remoteWs.gate.push({ type: 'upsert', workspace: remoteWorkspace('w-1', '保留工作区', ['s2']) })
          await flushAsync()
          const del = await gateway.rpcBridge('workspace/deleteSession', { args: { request: { sessionId: deleteTarget } } }, undefined, undefined)
          assert.equal(del.ok, true)
        } else {
          const del = await gateway.rpcBridge('workspace/deleteSession', { args: { request: { sessionId: deleteTarget } } }, undefined, undefined)
          assert.equal(del.ok, true)
          remoteWs.gate.push({ type: 'upsert', workspace: remoteWorkspace('w-1', '保留工作区', ['s2']) })
        }

        await waitFor(() => {
          const lastUpsert = [...wsFrames].reverse().find((f) => f.type === 'upsert')
          return (
            lastUpsert !== undefined &&
            lastUpsert.workspace.sessionIds.length === 1 &&
            lastUpsert.workspace.sessionIds[0] === toVirtual(SERVER_ID, 's2')
          )
        })
        assert.deepEqual(inventoryHistory.at(-1), ['s2'], `${mode}/${order}: inventory must drop deleted s1`)

        await waitFor(() => {
          const removedIds = evFrames
            .filter((f) => f.type === 'emit' && f.event === 'api-session/removed')
            .map((f) => f.args[0])
          return removedIds.includes(toVirtual(SERVER_ID, 's1')) && removedIds.includes(toVirtual(SERVER_ID, 's1-side'))
        })

        ac.abort()
        await Promise.allSettled([pumpWs, pumpEv])
      } finally {
        ac.abort()
        handle.uninstall()
      }
    }
  }
})

test('workspace/deleteSession error contract: virtualizes sessionId/remainingSessionIds, purges cache on session/not-found, and preserves cache on busy/unsupported/partial-failure', async () => {
  const gateway = new FakeTypertGateway()
  const relay = createFakeRelay()
  const historyCache = createSessionHistoryCache()
  const handle = installIntercept({
    raw: gateway,
    relay,
    getServerId: () => SERVER_ID,
    historyCache,
    lang: 'zh',
  })
  try {
    const mainV = toVirtual(SERVER_ID, 's-main')
    const childV = toVirtual(SERVER_ID, 's-child')
    const sideV = toVirtual(SERVER_ID, 's-sidechat')

    const seedPage = async () => {
      relay.invokeThrow = undefined
      relay.invokeValue = {
        records: [{ type: 'event', event: { type: 'user/message', seq: 1, time: 1700000000000, data: { text: 'cached' } } }],
        hasMore: false,
        cursor: 10,
      }
      const seeded = await gateway.rpcBridge(
        'session/events',
        { args: { request: { address: { kind: 'session', sessionId: mainV }, beforeSeq: 2, throughSeq: 10, maxMessages: 20 } } },
        undefined,
        undefined,
      )
      assert.equal(seeded.ok, true)
      assert.equal(handle.historyCacheStats().pageCount, 1)
    }

    await seedPage()

    // 1) workspace/session-delete-failed: virtualizes sessionId & remainingSessionIds, does NOT unconditionally purge cache.
    relay.invokeThrow = new RelayError('workspace/session-delete-failed', 'partial delete failed', 200, undefined, {
      sessionId: 's-main',
      remainingSessionIds: ['s-child', 's-sidechat'],
    })
    const failedRes = await gateway.rpcBridge(
      'workspace/deleteSession',
      { args: { request: { sessionId: mainV } } },
      undefined,
      undefined,
    )
    assert.equal(failedRes.ok, false)
    assert.equal(failedRes.error.code, 'workspace/session-delete-failed')
    assert.deepEqual(failedRes.error.details, {
      sessionId: mainV,
      remainingSessionIds: [childV, sideV],
    })
    assert.equal(handle.historyCacheStats().pageCount, 1, 'partial failure must not unconditionally purge historyCache')

    // 2) workspace/session-delete-busy: virtualizes sessionId, does NOT purge cache.
    relay.invokeThrow = new RelayError('workspace/session-delete-busy', 'session busy', 200, undefined, {
      sessionId: 's-main',
    })
    const busyRes = await gateway.rpcBridge(
      'workspace/deleteSession',
      { args: { request: { sessionId: mainV } } },
      undefined,
      undefined,
    )
    assert.equal(busyRes.ok, false)
    assert.equal(busyRes.error.code, 'workspace/session-delete-busy')
    assert.deepEqual(busyRes.error.details, { sessionId: mainV })
    assert.equal(handle.historyCacheStats().pageCount, 1, 'busy error must not purge historyCache')

    // 3) session/delete-unsupported: virtualizes sessionId, does NOT purge cache.
    relay.invokeThrow = new RelayError('session/delete-unsupported', 'unsupported', 200, undefined, {
      sessionId: 's-main',
    })
    const unsupportedRes = await gateway.rpcBridge(
      'workspace/deleteSession',
      { args: { request: { sessionId: mainV } } },
      undefined,
      undefined,
    )
    assert.equal(unsupportedRes.ok, false)
    assert.equal(unsupportedRes.error.code, 'session/delete-unsupported')
    assert.deepEqual(unsupportedRes.error.details, { sessionId: mainV })
    assert.equal(handle.historyCacheStats().pageCount, 1, 'unsupported error must not purge historyCache')

    // 4) session/not-found: virtualizes sessionId AND purges historyCache.
    relay.invokeThrow = new RelayError('session/not-found', 'not found', 200, undefined, {
      sessionId: 's-main',
    })
    const notFoundRes = await gateway.rpcBridge(
      'workspace/deleteSession',
      { args: { request: { sessionId: mainV } } },
      undefined,
      undefined,
    )
    assert.equal(notFoundRes.ok, false)
    assert.equal(notFoundRes.error.code, 'session/not-found')
    assert.deepEqual(notFoundRes.error.details, { sessionId: mainV })
    assert.equal(handle.historyCacheStats().pageCount, 0, 'session/not-found on deleteSession must purge historyCache')
  } finally {
    handle.uninstall()
  }
})

test('workspace/deleteSession filters late session/control baselines, projections, and reconnect baselines before derived state updates in single-relay and pool modes', async () => {
  for (const mode of ['single', 'pool']) {
    for (const deleteOutcome of ['ok', 'not-found']) {
      const ac = new AbortController()
      const gateway = new FakeTypertGateway()
      const localCtrlGate = createGate(ac.signal)
      gateway.openWireStream = async function (endpoint, payload, uplink, peer, legSignal, control) {
        gateway.streamCalls.push({ endpoint, payload, uplink, peer, signal: legSignal, control })
        return localCtrlGate.iterable
      }

      let catalogRequested = false
      let resolveCatalog
      const catalogPromise = new Promise((resolve) => {
        resolveCatalog = resolve
      })
      const relay = createControllableRelay({
        invoke(namespace, method, args, signal) {
          relay.invokes.push({ namespace, method, args, signal })
          const ep = `${namespace}/${method}`
          if (ep === 'session/modelCatalog' || ep === 'models/catalog') {
            catalogRequested = true
            return catalogPromise
          }
          if (ep === 'workspace/deleteSession') {
            if (deleteOutcome === 'not-found') {
              return Promise.reject(
                new RelayError('session/not-found', 'not found', 200, undefined, { sessionId: 's1' }),
              )
            }
            return Promise.resolve({ deletedSessionIds: ['s1'] })
          }
          return Promise.resolve(undefined)
        },
      })

      const poolEntries = [{ entryId: 'e1', serverId: SERVER_ID, displayName: 'Srv', client: relay }]
      const handle = installIntercept({
        raw: gateway,
        ...(mode === 'pool'
          ? { pool: { entries: () => poolEntries, getByServerId: (sid) => poolEntries.find((e) => e.serverId === sid) } }
          : { relay, getServerId: () => SERVER_ID }),
        historyCache: false,
      })

      const s1V = toVirtual(SERVER_ID, 's1')
      const s2V = toVirtual(SERVER_ID, 's2')
      try {
        const ctrlStream = await gateway.wireStream.open('session/control', { args: {} }, undefined, undefined, ac.signal)
        const ctrlIt = ctrlStream[Symbol.asyncIterator]()
        const ctrlFrames = []
        const pumpCtrl = (async () => {
          for await (const f of { [Symbol.asyncIterator]: () => ctrlIt }) ctrlFrames.push(f)
        })()

        localCtrlGate.push({ type: 'baseline', value: { projections: {} } })
        await waitFor(() => relay.streams.some((s) => s.namespace === 'session' && s.method === 'control'))
        const remoteCtrl1 = relay.streams.find((s) => s.namespace === 'session' && s.method === 'control')

        // Establish initial workingDirectoryHost mappings for s1 (to be deleted) and s2 (retained control).
        remoteCtrl1.gate.push({
          type: 'projection',
          sessionId: 's1',
          seq: 1,
          changes: [{ key: 'workingDirectoryHost', val: { id: 'ssh-alpha', cwd: '/remote/alpha' } }],
        })
        remoteCtrl1.gate.push({
          type: 'projection',
          sessionId: 's2',
          seq: 1,
          changes: [{ key: 'workingDirectoryHost', val: { id: 'ssh-beta', cwd: '/remote/beta' } }],
        })
        await waitFor(
          () =>
            ctrlFrames.some((f) => f.sessionId === s1V && f.key === 'workingDirectoryHost') &&
            ctrlFrames.some((f) => f.sessionId === s2V && f.key === 'workingDirectoryHost'),
        )
        assert.deepEqual(handle.resolveRemoteFileScope('/remote/alpha/test.png'), {
          serverId: SERVER_ID,
          sessionId: 's1',
          hostId: 'ssh-alpha',
        })
        assert.deepEqual(handle.resolveRemoteFileScope('/remote/beta/test.png'), {
          serverId: SERVER_ID,
          sessionId: 's2',
          hostId: 'ssh-beta',
        })

        // 1) Baseline buffered awaiting ensureRemoteDefault while workspace/deleteSession completes.
        remoteCtrl1.gate.push({
          type: 'baseline',
          value: {
            projections: {
              s1: {
                asOfSeq: 2,
                values: {
                  modelSelection: { lastUsed: null, next: null },
                  workingDirectoryHost: { id: 'ssh-alpha', cwd: '/remote/alpha' },
                },
              },
              s2: {
                asOfSeq: 2,
                values: {
                  modelSelection: { lastUsed: null, next: null },
                  workingDirectoryHost: { id: 'ssh-beta-2', cwd: '/remote/beta2' },
                },
              },
            },
          },
        })
        await waitFor(() => catalogRequested)

        const delRes = await gateway.rpcBridge(
          'workspace/deleteSession',
          { args: { request: { sessionId: s1V } } },
          undefined,
          undefined,
        )
        if (deleteOutcome === 'ok') {
          assert.equal(delRes.ok, true, `${mode}/${deleteOutcome}: delete should succeed`)
        } else {
          assert.equal(delRes.ok, false, `${mode}/${deleteOutcome}: delete should return session/not-found`)
          assert.equal(delRes.error.code, 'session/not-found')
        }
        assert.equal(
          handle.resolveRemoteFileScope('/remote/alpha/test.png'),
          undefined,
          `${mode}/${deleteOutcome}: delete must clear remoteSessionCwds for s1 immediately`,
        )

        const beforeRelease = ctrlFrames.length
        resolveCatalog({ models: [], defaultModel: { providerId: 'openai', modelId: 'gpt-5' } })
        await waitFor(() =>
          ctrlFrames
            .slice(beforeRelease)
            .some((f) => f.sessionId === s2V && f.key === 'workingDirectoryHost' && f.value?.cwd === '/remote/beta2'),
        )
        assert.equal(
          ctrlFrames.slice(beforeRelease).some((f) => f.sessionId === s1V),
          false,
          `${mode}/${deleteOutcome}: buffered ensureRemoteDefault baseline must not emit deleted s1`,
        )
        assert.equal(
          handle.resolveRemoteFileScope('/remote/alpha/test.png'),
          undefined,
          `${mode}/${deleteOutcome}: buffered ensureRemoteDefault baseline must not rewrite s1 file scope`,
        )
        assert.deepEqual(
          handle.resolveRemoteFileScope('/remote/beta2/test.png'),
          { serverId: SERVER_ID, sessionId: 's2', hostId: 'ssh-beta-2' },
          `${mode}/${deleteOutcome}: buffered ensureRemoteDefault baseline must still update retained s2`,
        )

        // 2) Late baseline arriving after delete.
        const beforeLateBaseline = ctrlFrames.length
        remoteCtrl1.gate.push({
          type: 'baseline',
          value: {
            projections: {
              s1: {
                asOfSeq: 3,
                values: { workingDirectoryHost: { id: 'ssh-alpha', cwd: '/remote/alpha-late' } },
              },
              s2: {
                asOfSeq: 3,
                values: { workingDirectoryHost: { id: 'ssh-beta-3', cwd: '/remote/beta3' } },
              },
            },
          },
        })
        await waitFor(() =>
          ctrlFrames
            .slice(beforeLateBaseline)
            .some((f) => f.sessionId === s2V && f.key === 'workingDirectoryHost' && f.value?.cwd === '/remote/beta3'),
        )
        assert.equal(
          ctrlFrames.slice(beforeLateBaseline).some((f) => f.sessionId === s1V),
          false,
          `${mode}/${deleteOutcome}: late baseline must not emit deleted s1`,
        )
        assert.equal(
          handle.resolveRemoteFileScope('/remote/alpha-late/test.png'),
          undefined,
          `${mode}/${deleteOutcome}: late baseline must not restore s1 file scope`,
        )
        assert.deepEqual(
          handle.resolveRemoteFileScope('/remote/beta3/test.png'),
          { serverId: SERVER_ID, sessionId: 's2', hostId: 'ssh-beta-3' },
          `${mode}/${deleteOutcome}: late baseline must update retained s2`,
        )

        // 3) Late incremental projection arriving after delete.
        const beforeLateProj = ctrlFrames.length
        remoteCtrl1.gate.push({
          type: 'projection',
          sessionId: 's1',
          seq: 4,
          changes: [{ key: 'workingDirectoryHost', val: { id: 'ssh-alpha', cwd: '/remote/alpha-proj' } }],
        })
        remoteCtrl1.gate.push({
          type: 'projection',
          sessionId: 's2',
          seq: 4,
          changes: [{ key: 'workingDirectoryHost', val: { id: 'ssh-beta-4', cwd: '/remote/beta4' } }],
        })
        await waitFor(() =>
          ctrlFrames
            .slice(beforeLateProj)
            .some((f) => f.sessionId === s2V && f.key === 'workingDirectoryHost' && f.value?.cwd === '/remote/beta4'),
        )
        assert.equal(
          ctrlFrames.slice(beforeLateProj).some((f) => f.sessionId === s1V),
          false,
          `${mode}/${deleteOutcome}: late projection must not emit deleted s1`,
        )
        assert.equal(
          handle.resolveRemoteFileScope('/remote/alpha-proj/test.png'),
          undefined,
          `${mode}/${deleteOutcome}: late projection must not restore s1 file scope`,
        )
        assert.deepEqual(
          handle.resolveRemoteFileScope('/remote/beta4/test.png'),
          { serverId: SERVER_ID, sessionId: 's2', hostId: 'ssh-beta-4' },
          `${mode}/${deleteOutcome}: late projection must update retained s2`,
        )

        // 4) Reconnect baseline after transient disconnect.
        relay.transition('offline')
        remoteCtrl1.gate.finish()
        await flushAsync()
        relay.transition('online')
        await waitFor(() => relay.streams.filter((s) => s.namespace === 'session' && s.method === 'control').length === 2)
        const remoteCtrl2 = relay.streams.filter((s) => s.namespace === 'session' && s.method === 'control')[1]

        const beforeReconnect = ctrlFrames.length
        remoteCtrl2.gate.push({
          type: 'baseline',
          value: {
            projections: {
              s1: {
                asOfSeq: 5,
                values: { workingDirectoryHost: { id: 'ssh-alpha', cwd: '/remote/alpha-reconnect' } },
              },
              s2: {
                asOfSeq: 5,
                values: { workingDirectoryHost: { id: 'ssh-beta-5', cwd: '/remote/beta5' } },
              },
            },
          },
        })
        await waitFor(() =>
          ctrlFrames
            .slice(beforeReconnect)
            .some((f) => f.sessionId === s2V && f.key === 'workingDirectoryHost' && f.value?.cwd === '/remote/beta5'),
        )
        assert.equal(
          ctrlFrames.slice(beforeReconnect).some((f) => f.sessionId === s1V),
          false,
          `${mode}/${deleteOutcome}: reconnect baseline must not emit deleted s1`,
        )
        assert.equal(
          handle.resolveRemoteFileScope('/remote/alpha-reconnect/test.png'),
          undefined,
          `${mode}/${deleteOutcome}: reconnect baseline must not restore s1 file scope`,
        )
        assert.deepEqual(
          handle.resolveRemoteFileScope('/remote/beta5/test.png'),
          { serverId: SERVER_ID, sessionId: 's2', hostId: 'ssh-beta-5' },
          `${mode}/${deleteOutcome}: reconnect baseline must update retained s2`,
        )

        ac.abort()
        await Promise.allSettled([pumpCtrl])
      } finally {
        ac.abort()
        handle.uninstall()
      }
    }
  }
})
