import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { Module } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'
import * as pluginFsAtomic from '../lib/fs-atomic.js'
import * as plugin from '../lib/hosted-pwa/protocol.js'
import * as peerCrypto from '../lib/peer/crypto.js'
import * as edgeRelay from '../lib/peer/edge-relay.js'
import * as punch from '../lib/peer/punch.js'
import * as versions from '../lib/peer/version-sync.js'
import * as wire from '../lib/peer/wire.js'
import * as eventsForwardGuard from '../lib/shared/events-forward-guard.js'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// Use the checked-out gateway source so the root suite also works without a gateway build.
async function gatewayModule(file) {
  const source = readFileSync(new URL('../gateway-server/src/' + file, import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  })
  return import('data:text/javascript;base64,' + Buffer.from(outputText).toString('base64'))
}

async function gatewayPeerHubModules(t, names) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'zr-parity-peer-hub-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }))
  for (const name of names) {
    const source = readFileSync(path.join(REPO_ROOT, 'gateway-server', 'src', 'peer-hub', `${name}.ts`), 'utf8')
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        verbatimModuleSyntax: true,
      },
    })
    writeFileSync(path.join(dir, `${name}.js`), outputText)
  }
  const loaded = {}
  for (const name of names) {
    loaded[name] = await import(pathToFileURL(path.join(dir, `${name}.js`)).href)
  }
  return loaded
}

test('hosted PWA peers agree on framing and exchange an OPEN with initial data', async () => {
  const gateway = await gatewayModule('pwa-tunnel/protocol.ts')
  assert.deepEqual(gateway.HostedFrameType, plugin.HostedFrameType)
  for (const key of [
    'HOSTED_MAGIC', 'HOSTED_VERSION', 'HOSTED_HEADER_BYTES', 'HOSTED_MAX_PAYLOAD_BYTES',
    'HOSTED_DEFAULT_WINDOW_BYTES', 'HOSTED_MAX_WINDOW_BYTES', 'HOSTED_CREDIT_THRESHOLD_RATIO',
    'HOSTED_MAX_CONNS_PER_DEVICE',
  ]) assert.equal(gateway[key], plugin[key], key)

  const meta = {
    v: 1, routeId: '0123456789abcdef0123456789abcdef', generation: 3,
    connId: 'conn-12345678', sni: 'd-0123456789abcdef.pwa.example.com',
    clientIp: '203.0.113.10', transport: 'plain-http',
  }
  const initialBytes = Buffer.from('GET / HTTP/1.1\r\nHost: example.com\r\n\r\n')
  const payload = plugin.encodeOpenPayload(meta, initialBytes)
  assert.deepEqual(gateway.encodeOpenPayload(meta, initialBytes), payload)
  for (const [sender, receiver] of [[gateway, plugin], [plugin, gateway]]) {
    const type = sender.HostedFrameType.OPEN
    const frame = sender.encodeHostedFrame(type, 0x12345678, 7, payload)
    const decoded = receiver.decodeHostedFrame(frame)
    assert.equal(decoded.type, type)
    assert.equal(decoded.connHash, 0x12345678)
    assert.equal(decoded.streamSeq, 7)
    assert.deepEqual(receiver.parseOpenPayload(decoded.payload), { meta, initialBytes })
  }

  // The plugin also reads legacy unprefixed metadata and optional relay identifiers.
  const extended = { ...meta, ingressRelayId: 'edge-us-west-1', homeRelayId: 'home-eu-central-2' }
  const legacy = Buffer.from(JSON.stringify(extended))
  assert.deepEqual(plugin.parseOpenPayload(legacy), { meta: extended, initialBytes: Buffer.alloc(0) })
  const padded = plugin.encodeOpenPayload({ ...extended, extra: 'x'.repeat(4096) })
  assert.ok(plugin.parseOpenPayload(padded))
  assert.equal(gateway.parseOpenPayload(padded), null)
  assert.throws(() => gateway.encodeOpenPayload({ ...extended, extra: 'x'.repeat(4096) }))
})

test('plugin and gateway agree on version parsing, ordering and update selection', async () => {
  const gateway = await gatewayModule('update/version.ts')
  const inputs = [
    '0.1.0', '0.2.0', 'v1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-1',
    '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0', '2.5.1+build.9', '2.5.1', 'not-a-version',
  ]
  for (const a of inputs) {
    assert.deepEqual(versions.parseSemver(a), gateway.parseSemver(a), a)
    for (const b of inputs) {
      assert.equal(versions.compareSemver(a, b), gateway.compareSemver(a, b), a + ' vs ' + b)
      assert.equal(versions.maxSemver(a, b), gateway.maxSemver(a, b), a + ' vs ' + b)
    }
  }
})

test('plugin and gateway agree on peer crypto signatures, joinKey rejection, and strict plugin nodeId casing', async () => {
  const gwCrypto = await gatewayModule('peer-hub/peer-crypto.ts')
  let id = peerCrypto.generatePeerIdentity()
  while (!/[a-f]/.test(id.nodeId)) id = peerCrypto.generatePeerIdentity()
  const networkId = '0123456789abcdef'
  const challengeHex = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'
  const timestamp = 1700000000000

  const authSig = peerCrypto.signGatewayChallenge({
    privateKeyHex: id.privateKeyHex,
    publicKeyHex: id.publicKeyHex,
    challengeHex,
    networkId,
    nodeId: id.nodeId,
    timestamp,
  })
  assert.equal(
    gwCrypto.verifyGatewayChallengeSignature({
      networkId,
      nodeId: id.nodeId,
      publicKeyHex: id.publicKeyHex,
      challengeHex,
      timestamp,
      signatureHex: authSig,
    }),
    true,
  )
  assert.equal(
    peerCrypto.verifyGatewayChallenge({
      networkId,
      nodeId: id.nodeId,
      publicKeyHex: id.publicKeyHex,
      challengeHex,
      timestamp,
      signatureHex: authSig,
    }),
    true,
  )

  const leaveSig = peerCrypto.signGatewayLeave({
    privateKeyHex: id.privateKeyHex,
    publicKeyHex: id.publicKeyHex,
    networkId,
    nodeId: id.nodeId,
    timestamp,
  })
  assert.equal(
    gwCrypto.verifyGatewayLeaveSignature({
      networkId,
      nodeId: id.nodeId,
      publicKeyHex: id.publicKeyHex,
      timestamp,
      signatureHex: leaveSig,
    }),
    true,
  )

  // Both sides must agree on valid joinKey proof AND reject empty joinKey.
  const proofHex = peerCrypto.computeJoinKeyProof({
    joinKey: 'secret-join-key',
    challengeHex,
    networkId,
    nodeId: id.nodeId,
  })
  assert.equal(
    peerCrypto.verifyJoinKeyProof({ joinKey: 'secret-join-key', challengeHex, networkId, nodeId: id.nodeId, proofHex }),
    true,
  )
  assert.equal(
    gwCrypto.verifyJoinKeyProofHex({ joinKey: 'secret-join-key', challengeHex, networkId, nodeId: id.nodeId, proofHex }),
    true,
  )

  const emptyProofHex = peerCrypto.computeJoinKeyProof({
    joinKey: '',
    challengeHex,
    networkId,
    nodeId: id.nodeId,
  })
  assert.equal(
    peerCrypto.verifyJoinKeyProof({ joinKey: '', challengeHex, networkId, nodeId: id.nodeId, proofHex: emptyProofHex }),
    false,
  )
  assert.equal(
    gwCrypto.verifyJoinKeyProofHex({ joinKey: '', challengeHex, networkId, nodeId: id.nodeId, proofHex: emptyProofHex }),
    false,
  )

  // Plugin side keeps verifySelfCertifyingNodeId strictly lowercase to protect TOFU state-store keys.
  assert.equal(peerCrypto.verifySelfCertifyingNodeId(id.nodeId, id.publicKeyHex), true)
  assert.equal(peerCrypto.verifySelfCertifyingNodeId(id.nodeId.toUpperCase(), id.publicKeyHex), false)
})

test('plugin and gateway agree on 28-byte relay routing frame header layout', async () => {
  const gwRelay = await gatewayModule('peer-hub/relay-frame.ts')
  assert.equal(gwRelay.RELAY_FRAME_MAGIC, wire.PEER_FRAME_MAGIC)
  assert.equal(gwRelay.RELAY_FRAME_VERSION, wire.PEER_FRAME_VERSION)
  assert.equal(gwRelay.RELAY_HEADER_BYTES, wire.PEER_HEADER_BYTES)
  assert.equal(gwRelay.RELAY_MIN_FRAME_BYTES, wire.PEER_HEADER_BYTES + wire.PEER_AEAD_TAG_BYTES)
  assert.equal(gwRelay.RELAY_MAX_FRAME_BYTES, wire.PEER_MAX_FRAME_BYTES)
  assert.equal(gwRelay.RELAY_FRAME_TYPE_HELLO, wire.PeerFrameType.HELLO)

  const header = wire.encodeFrameHeader({
    magic: wire.PEER_FRAME_MAGIC,
    version: wire.PEER_FRAME_VERSION,
    frameType: wire.PeerFrameType.DATA,
    srcNodeId: '01234567',
    dstNodeId: '89abcdef',
    streamId: 42,
    seq: 9n,
    ack: 3,
  })
  const udpFrame = Buffer.concat([header, Buffer.alloc(wire.PEER_AEAD_TAG_BYTES + 32)])
  assert.deepEqual(gwRelay.readRelayHeader(udpFrame), {
    srcNodeId: '01234567',
    dstNodeId: '89abcdef',
    frameType: wire.PeerFrameType.DATA,
    totalBytes: udpFrame.length,
  })
  const tooLarge = Buffer.concat([header, Buffer.alloc(wire.PEER_MAX_FRAME_BYTES + 1 - header.length)])
  assert.equal(gwRelay.readRelayHeader(tooLarge), null)
})

test('plugin and gateway agree on egressTagForIp and strict decimal IPv4 parsing', async (t) => {
  const gwEgress = await gatewayModule('peer-hub/egress-tag.ts')
  const { 'udp-stun': gwStun } = await gatewayPeerHubModules(t, ['peer-crypto', 'udp-stun'])

  const samples = [
    '203.0.113.10',
    '203.0.113.99',
    '::ffff:203.0.113.10',
    '2001:db8:abcd:1::1',
    '[2001:db8:abcd:2::99]',
    '01.2.3.4',
    '203.0.113.01',
    '1..2.3',
    '1.2.3.4abc',
    ' 1.2.3.4 ',
    '256.0.0.1',
    '0x1.2.3.4',
    '',
    'not-an-ip',
  ]
  for (const ip of samples) {
    assert.equal(punch.egressTagForIp(ip), gwEgress.egressTagForIp(ip), `egressTagForIp(${JSON.stringify(ip)})`)
  }
  assert.ok(punch.egressTagForIp('203.0.113.10'))
  assert.equal(punch.egressTagForIp('203.0.113.10'), punch.egressTagForIp('::ffff:203.0.113.99'))
  for (const badIpv4 of ['01.2.3.4', '203.0.113.01', '1..2.3', '1.2.3.4abc', '256.0.0.1', '0x1.2.3.4']) {
    assert.equal(punch.egressTagForIp(badIpv4), null, `punch rejects ${badIpv4}`)
    assert.equal(gwEgress.egressTagForIp(badIpv4), null, `gateway egressTag rejects ${badIpv4}`)
  }

  // Verify udp-stun strict decimal IPv4 validation via real buildRfc5389BindingResponse.
  const req = Buffer.alloc(20)
  req.writeUInt16BE(0x0001, 0)
  req.writeUInt16BE(0, 2)
  req.writeUInt32BE(0x2112a442, 4)
  req.fill(0x5a, 8, 20)
  assert.ok(gwStun.buildRfc5389BindingResponse(req, { address: '203.0.113.10', port: 43210 }))
  for (const badIpv4 of ['01.2.3.4', '203.0.113.01', '1..2.3', '1.2.3.4abc', ' 203.0.113.10', '256.0.0.1', '0x1.2.3.4']) {
    assert.equal(
      gwStun.buildRfc5389BindingResponse(req, { address: badIpv4, port: 43210 }),
      null,
      `udp-stun rejects ${JSON.stringify(badIpv4)}`,
    )
  }

  // Verify edge-relay strict IPv4 parsing rejects leading zeros when validating public probe origins.
  assert.equal(edgeRelay.validateEdgeProbeOrigin('https://1.1.1.1', { requirePublic: true })?.origin, 'https://1.1.1.1')
  assert.equal(edgeRelay.validateEdgeProbeOrigin('https://01.1.1.1', { requirePublic: true }), null)
})

test('shared events-forward-guard validates waterfall, cancel, and session emit frames', () => {
  assert.equal(eventsForwardGuard.isEventId('ev-1'), true)
  assert.equal(eventsForwardGuard.isEventId(''), false)
  assert.equal(eventsForwardGuard.isEventId(123), false)

  assert.equal(
    eventsForwardGuard.isForwardableWaterfall({
      type: 'waterfall',
      event: 'tool/run',
      eventId: 'ev-1',
      agentId: 'ag-1',
      request: { ok: true },
    }),
    true,
  )
  assert.equal(
    eventsForwardGuard.isForwardableWaterfall({
      type: 'waterfall',
      event: 'tool/run',
      eventId: 'ev-1',
      agentId: 'ag-1',
      request: { agent: 'forbidden' },
    }),
    false,
  )
  assert.equal(eventsForwardGuard.isForwardableCancel({ type: 'cancel', eventId: 'ev-1' }), true)
  assert.equal(eventsForwardGuard.isForwardableCancel({ type: 'cancel', eventId: '' }), false)

  const parsed = eventsForwardGuard.parseForwardableSessionEmit({
    type: 'emit',
    event: 'api-session/status',
    args: ['sess-1', true],
  })
  assert.ok(parsed)
  assert.equal(parsed.sessionId, 'sess-1')
  assert.deepEqual(parsed.buildFrame(), { type: 'emit', event: 'api-session/status', args: ['sess-1', true] })
  assert.deepEqual(parsed.buildVirtualFrame((id) => `v:${id}`), {
    type: 'emit',
    event: 'api-session/status',
    args: ['v:sess-1', true],
  })
})

test('plugin and gateway fs-atomic helpers agree on win32 transient rename retry and atomic write semantics', async (t) => {
  const gwFsAtomic = await gatewayModule('shared/fs-atomic.ts')
  const dir = mkdtempSync(path.join(os.tmpdir(), 'zr-parity-fs-atomic-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  for (const [label, mod] of [['plugin', pluginFsAtomic], ['gateway', gwFsAtomic]]) {
    const delays = []
    let calls = 0
    mod.renameWithRetrySync('src', 'dst', {
      platform: 'win32',
      baseDelayMs: 5,
      sleepFn: (ms) => delays.push(ms),
      renameFn: () => {
        calls += 1
        if (calls === 1) throw Object.assign(new Error('perm'), { code: 'EPERM' })
        if (calls === 2) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
        if (calls === 3) throw Object.assign(new Error('access'), { code: 'EACCES' })
      },
    })
    assert.equal(calls, 4, `${label}: retries EPERM/EBUSY/EACCES before succeeding`)
    assert.deepEqual(delays, [5, 10, 20], `${label}: exponential backoff matches`)

    const linuxDelays = []
    assert.throws(() => {
      mod.renameWithRetrySync('src', 'dst', {
        platform: 'linux',
        sleepFn: (ms) => linuxDelays.push(ms),
        renameFn: () => { throw Object.assign(new Error('perm'), { code: 'EPERM' }) },
      })
    }, { code: 'EPERM' })
    assert.deepEqual(linuxDelays, [], `${label}: does not retry on non-win32`)

    const nonTransientDelays = []
    assert.throws(() => {
      mod.renameWithRetrySync('src', 'dst', {
        platform: 'win32',
        sleepFn: (ms) => nonTransientDelays.push(ms),
        renameFn: () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }) },
      })
    }, { code: 'ENOENT' })
    assert.deepEqual(nonTransientDelays, [], `${label}: does not retry ENOENT on win32`)

    const textFile = path.join(dir, `${label}-text.json`)
    mod.atomicWriteFileSync(textFile, '{"ok":true}\n', { mode: 0o600 })
    assert.equal(readFileSync(textFile, 'utf8'), '{"ok":true}\n', `${label}: atomicWriteFileSync utf8`)

    const binFile = path.join(dir, `${label}-bin.key`)
    const payload = Buffer.from([1, 2, 3, 4, 255])
    mod.atomicWriteFileSync(binFile, payload, { mode: 0o600 })
    assert.deepEqual(readFileSync(binFile), payload, `${label}: atomicWriteFileSync binary`)
  }
})

async function pluginClientModule(file) {
  const source = readFileSync(path.join(REPO_ROOT, 'src', 'client', file), 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  })
  return import('data:text/javascript;base64,' + Buffer.from(outputText).toString('base64'))
}

test('plugin and gateway clipboard helpers agree on isSecureContext, dialog[open] fallback, and shouldContinue', async () => {
  const pluginClipboard = await pluginClientModule('clipboard.ts')
  const gatewayClipboard = await gatewayModule('web/clipboard.ts')

  for (const [label, mod] of [['plugin', pluginClipboard], ['gateway', gatewayClipboard]]) {
    assert.equal(await mod.copyTextToClipboard(''), false, `${label}: rejects empty text`)

    let preCheckWrites = 0
    assert.equal(
      await mod.copyTextToClipboard('abc', {
        shouldContinue: () => false,
        navigator: { clipboard: { writeText: async () => { preCheckWrites += 1 } } },
      }),
      false,
      `${label}: aborts before writeText when shouldContinue is false`,
    )
    assert.equal(preCheckWrites, 0, `${label}: must not touch clipboard when shouldContinue is false`)

    let postCheckExecCalls = 0
    let continueFlag = true
    assert.equal(
      await mod.copyTextToClipboard('abc', {
        shouldContinue: () => continueFlag,
        navigator: {
          clipboard: {
            writeText: async () => {
              continueFlag = false
              throw new Error('denied')
            },
          },
        },
        document: {
          body: { appendChild() {}, removeChild() {} },
          createElement() {
            throw new Error('must not create textarea after shouldContinue turns false')
          },
          execCommand() {
            postCheckExecCalls += 1
            return true
          },
        },
      }),
      false,
      `${label}: aborts fallback when shouldContinue flips false during async writeText`,
    )
    assert.equal(postCheckExecCalls, 0, `${label}: no execCommand after cancellation`)

    let secureWriteCalled = false
    const dialogNodes = []
    const bodyNodes = []
    const dialogEl = {
      appendChild(node) { dialogNodes.push(node); return node },
      removeChild(node) { dialogNodes.pop(); return node },
    }
    const bodyEl = {
      appendChild(node) { bodyNodes.push(node); return node },
      removeChild(node) { bodyNodes.pop(); return node },
    }
    let copiedInDialog = ''
    let activeRestored = false
    const ok = await mod.copyTextToClipboard('secret-code', {
      isSecureContext: false,
      navigator: {
        clipboard: {
          writeText: async () => { secureWriteCalled = true },
        },
      },
      document: {
        body: bodyEl,
        activeElement: {
          focus() { activeRestored = true },
          closest(sel) { return sel === 'dialog[open]' ? dialogEl : null },
        },
        createElement() {
          return {
            value: '',
            readOnly: false,
            style: { position: '', top: '', left: '', opacity: '', pointerEvents: '' },
            setAttribute() {},
            focus() {},
            select() {},
            setSelectionRange() {},
          }
        },
        execCommand(cmd) {
          assert.equal(cmd, 'copy')
          copiedInDialog = dialogNodes[0]?.value ?? ''
          return dialogNodes.length === 1 && bodyNodes.length === 0
        },
      },
    })
    assert.equal(ok, true, `${label}: mounts fallback textarea in dialog[open] when isSecureContext is false`)
    assert.equal(secureWriteCalled, false, `${label}: skips navigator.clipboard when isSecureContext is false`)
    assert.equal(copiedInDialog, 'secret-code', `${label}: copies exact text via dialog[open] textarea`)
    assert.equal(dialogNodes.length, 0, `${label}: removes fallback textarea from dialog[open]`)
    assert.equal(activeRestored, true, `${label}: restores focus to previous activeElement`)
  }
})

test('plugin and gateway useCopyFeedback hooks guard unmount, monotonic attempts, and timer cleanup', async (t) => {
  const savedSetTimeout = globalThis.setTimeout
  const savedClearTimeout = globalThis.clearTimeout
  const timers = new Map()
  let nextTimerId = 1
  globalThis.setTimeout = (fn, ms) => {
    const id = nextTimerId++
    timers.set(id, { fn, ms })
    return id
  }
  globalThis.clearTimeout = (id) => {
    timers.delete(id)
  }
  t.after(() => {
    timers.clear()
    globalThis.setTimeout = savedSetTimeout
    globalThis.clearTimeout = savedClearTimeout
  })

  for (const [label, relPath] of [
    ['plugin', 'src/client/use-copy-feedback.ts'],
    ['gateway', 'gateway-server/src/web/use-copy-feedback.ts'],
  ]) {
    timers.clear()
    let hookStates = []
    let hookIndex = 0
    let cleanups = []
    let mounted = false
    const fakeReact = {
      useState(init) {
        const idx = hookIndex++
        if (!(idx in hookStates)) hookStates[idx] = typeof init === 'function' ? init() : init
        const set = (next) => {
          hookStates[idx] = typeof next === 'function' ? next(hookStates[idx]) : next
        }
        return [hookStates[idx], set]
      },
      useRef(init) {
        const idx = hookIndex++
        if (!(idx in hookStates)) hookStates[idx] = { current: init }
        return hookStates[idx]
      },
      useCallback(fn) { return fn },
      useEffect(fn) {
        if (!mounted) {
          mounted = true
          const cleanup = fn()
          if (typeof cleanup === 'function') cleanups.push(cleanup)
        }
      },
    }

    const pendingCopies = []
    const mockClipboard = {
      copyTextToClipboard(text, opts) {
        return new Promise((resolve) => {
          pendingCopies.push({ text, opts, resolve })
        })
      },
    }

    const absPath = path.join(REPO_ROOT, relPath)
    const source = readFileSync(absPath, 'utf8')
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
      fileName: absPath,
    })
    const mod = new Module(absPath)
    mod.require = (id) => {
      if (id === 'react') return fakeReact
      if (id.includes('clipboard')) return mockClipboard
      throw new Error(`unexpected import ${id}`)
    }
    mod._compile(outputText, absPath)
    const { useCopyFeedback } = mod.exports

    let copiedCount = 0
    let failedCount = 0
    const render = () => {
      hookIndex = 0
      return useCopyFeedback({
        resetMs: 1800,
        onCopied: () => { copiedCount += 1 },
        onCopyFailed: () => { failedCount += 1 },
      })
    }

    // Attempt 1 starts, then Attempt 2 supersedes Attempt 1 before Attempt 1 resolves.
    let handle = render()
    const p1 = handle.copy('first')
    const p2 = render().copy('second')
    assert.equal(pendingCopies.length, 2, `${label}: both copy attempts issued`)
    assert.equal(pendingCopies[0].opts.shouldContinue(), false, `${label}: superseded attempt shouldContinue is false`)
    assert.equal(pendingCopies[1].opts.shouldContinue(), true, `${label}: latest attempt shouldContinue is true`)

    pendingCopies[0].resolve(true)
    assert.equal(await p1, false, `${label}: stale attempt result is discarded`)
    assert.equal(render().copied, false, `${label}: stale attempt does not flip copied`)
    assert.equal(failedCount, 0, `${label}: stale attempt does not trigger onCopyFailed`)

    pendingCopies[1].resolve(true)
    assert.equal(await p2, true, `${label}: latest attempt succeeds`)
    handle = render()
    assert.equal(handle.copied, true, `${label}: sets copied=true`)
    assert.equal(handle.failed, false, `${label}: sets failed=false`)
    assert.equal(copiedCount, 1, `${label}: invokes onCopied once`)
    assert.equal(failedCount, 0, `${label}: successful copy does not invoke onCopyFailed`)
    assert.equal(timers.size, 1, `${label}: schedules exactly one reset timer`)

    // Timer firing resets copied to false.
    const [[timerId, entry]] = [...timers.entries()]
    assert.equal(entry.ms, 1800, `${label}: uses configured resetMs`)
    timers.delete(timerId)
    entry.fn()
    assert.equal(render().copied, false, `${label}: timer resets copied to false`)

    // Failed copy sets failed=true, invokes onCopyFailed once, and leaves no timer.
    const p3 = render().copy('third')
    pendingCopies[2].resolve(false)
    assert.equal(await p3, false, `${label}: returns false on copy failure`)
    handle = render()
    assert.equal(handle.copied, false)
    assert.equal(handle.failed, true, `${label}: sets failed=true on failure`)
    assert.equal(failedCount, 1, `${label}: invokes onCopyFailed once on active failure`)
    assert.equal(timers.size, 0, `${label}: no timer on failure`)

    // Resetting while an attempt is in-flight suppresses onCopyFailed even if it resolves false.
    const pReset = render().copy('reset-target')
    render().reset()
    assert.equal(pendingCopies[3].opts.shouldContinue(), false, `${label}: reset invalidates in-flight shouldContinue`)
    pendingCopies[3].resolve(false)
    assert.equal(await pReset, false, `${label}: reset attempt resolves false`)
    assert.equal(render().failed, false, `${label}: reset attempt does not flip failed`)
    assert.equal(failedCount, 1, `${label}: reset attempt does not trigger onCopyFailed`)

    // Unmount cancels active timer and invalidates in-flight shouldContinue.
    const p4 = render().copy('fourth')
    pendingCopies[4].resolve(true)
    await p4
    assert.equal(timers.size, 1, `${label}: active timer before unmount`)
    const p5 = render().copy('fifth')
    assert.equal(pendingCopies[5].opts.shouldContinue(), true)
    for (const fn of cleanups) fn()
    assert.equal(timers.size, 0, `${label}: unmount clears pending timer`)
    assert.equal(pendingCopies[5].opts.shouldContinue(), false, `${label}: unmount invalidates in-flight shouldContinue`)
    pendingCopies[5].resolve(false)
    assert.equal(await p5, false, `${label}: post-unmount resolution is ignored`)
    assert.equal(failedCount, 1, `${label}: post-unmount failure does not trigger onCopyFailed`)
  }
})

test('shared events-forward-guard validates host and wire catalog invalidation emits', () => {
  assert.equal(eventsForwardGuard.CATALOG_INVALIDATION_WIRE_EVENT, 'llm/adapters-updated')
  assert.deepEqual(
    [...eventsForwardGuard.CATALOG_INVALIDATION_SOURCE_EVENTS].sort(),
    [
      'credentials/record-updated',
      'credentials/reference-updated',
      'llm/adapters-updated',
      'llm/models-updated',
      'settings/document-updated',
    ],
  )

  const frameA = eventsForwardGuard.buildCatalogInvalidationFrame()
  const frameB = eventsForwardGuard.buildCatalogInvalidationFrame()
  assert.deepEqual(frameA, { type: 'emit', event: 'llm/adapters-updated', args: [] })
  assert.notEqual(frameA, frameB)

  for (const event of eventsForwardGuard.CATALOG_INVALIDATION_SOURCE_EVENTS) {
    assert.equal(eventsForwardGuard.isHostCatalogInvalidationEmit({ type: 'emit', event, args: [] }), true, event)
    assert.equal(
      eventsForwardGuard.isHostCatalogInvalidationEmit({ type: 'emit', event, args: [{ secret: 'token' }, 'extra'] }),
      true,
      `${event} with payload args`,
    )
  }

  for (const badHost of [
    { type: 'emit', event: 'llm/adapters-updated', args: [], extra: 1 },
    { type: 'emit', event: 'llm/adapters-updated' },
    { type: 'waterfall', event: 'llm/adapters-updated', args: [] },
    { type: 'emit', event: 'settings/document-updated', args: 'bad' },
    { type: 'emit', event: 'api-session/added', args: [] },
    { type: 'emit', event: 'api-session/status', args: ['s1', true] },
  ]) {
    assert.equal(eventsForwardGuard.isHostCatalogInvalidationEmit(badHost), false, JSON.stringify(badHost))
  }

  assert.equal(
    eventsForwardGuard.isWireCatalogInvalidationEmit({ type: 'emit', event: 'llm/adapters-updated', args: [] }),
    true,
  )
  for (const badWire of [
    { type: 'emit', event: 'llm/adapters-updated', args: ['x'] },
    { type: 'emit', event: 'llm/adapters-updated', args: [], extra: 1 },
    { type: 'emit', event: 'llm/adapters-updated', args: null },
    { type: 'cancel', event: 'llm/adapters-updated', args: [] },
    { type: 'emit', event: 'llm/models-updated', args: [] },
    { type: 'emit', event: 'settings/document-updated', args: [] },
    { type: 'emit', event: 'credentials/record-updated', args: [] },
    { type: 'emit', event: 'credentials/reference-updated', args: [] },
  ]) {
    assert.equal(eventsForwardGuard.isWireCatalogInvalidationEmit(badWire), false, JSON.stringify(badWire))
  }
})
