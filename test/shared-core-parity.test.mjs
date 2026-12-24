import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import * as sharedHostedPwa from '#shared-protocol/hosted-pwa'
import * as sharedIce from '#shared-protocol/ice'
import * as sharedIp from '#shared-protocol/ip'
import * as sharedPeerCrypto from '#shared-protocol/peer-crypto'
import * as sharedRelayFrame from '#shared-protocol/relay-frame'
import * as sharedSemver from '#shared-protocol/semver'

import * as pluginHostedPwa from '../lib/hosted-pwa/protocol.js'
import * as pluginGuidance from '../lib/hosted-pwa/guidance.js'
import * as pluginPeerCrypto from '../lib/peer/crypto.js'
import * as pluginPunch from '../lib/peer/punch.js'
import * as pluginVersions from '../lib/peer/version-sync.js'
import * as pluginWire from '../lib/peer/wire.js'
import * as eventsForwardGuard from '../lib/shared/events-forward-guard.js'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const gatewayDist = path.join(repoRoot, 'gateway-server', 'dist')

async function loadGatewayDistIfBuilt(rel) {
  const full = path.join(gatewayDist, rel)
  if (!existsSync(full)) return null
  return import(pathToFileURL(full).href)
}

test('root and gateway source modules import from the single #shared-protocol/* source of truth', () => {
  const expectedImports = [
    ['src/hosted-pwa/protocol.ts', '#shared-protocol/hosted-pwa'],
    ['gateway-server/src/pwa-tunnel/protocol.ts', '#shared-protocol/hosted-pwa'],
    ['src/peer/crypto.ts', '#shared-protocol/peer-crypto'],
    ['gateway-server/src/peer-hub/peer-crypto.ts', '#shared-protocol/peer-crypto'],
    ['src/peer/wire.ts', '#shared-protocol/relay-frame'],
    ['gateway-server/src/peer-hub/relay-frame.ts', '#shared-protocol/relay-frame'],
    ['src/peer/punch.ts', '#shared-protocol/ip'],
    ['gateway-server/src/peer-hub/relay-edge.ts', '#shared-protocol/ip'],
    ['src/peer/edge-relay.ts', '#shared-protocol/ip'],
    ['gateway-server/src/http/auth.ts', '#shared-protocol/ip'],
    ['gateway-server/src/peer-hub/udp-stun.ts', '#shared-protocol/ip'],
    ['src/peer/version-sync.ts', '#shared-protocol/semver'],
    ['gateway-server/src/update/version.ts', '#shared-protocol/semver'],
    ['src/hosted-pwa/guidance.ts', '#shared-protocol/ice'],
    ['gateway-server/src/config.ts', '#shared-protocol/ice'],
    ['src/intercept.ts', './shared/events-forward-guard.js'],
    ['src/relay-server.ts', './shared/events-forward-guard.js'],
  ]
  for (const [relFile, spec] of expectedImports) {
    const text = readFileSync(path.join(repoRoot, relFile), 'utf8')
    assert.ok(text.includes(spec), `${relFile} must import ${spec}`)
  }

  // Re-exported functions in root lib/ are referentially identical to #shared-protocol/*.
  assert.equal(pluginHostedPwa.encodeHostedFrame, sharedHostedPwa.encodeHostedFrame)
  assert.equal(pluginHostedPwa.decodeHostedFrame, sharedHostedPwa.decodeHostedFrame)
  assert.equal(pluginHostedPwa.encodeOpenPayload, sharedHostedPwa.encodeOpenPayload)
  assert.equal(pluginHostedPwa.parseOpenPayload, sharedHostedPwa.parseOpenPayload)
  assert.equal(pluginPeerCrypto.verifySelfCertifyingNodeId, sharedPeerCrypto.verifySelfCertifyingNodeId)
  assert.equal(pluginPeerCrypto.verifyJoinKeyProof, sharedPeerCrypto.verifyJoinKeyProof)
  assert.equal(pluginWire.encodeFrameHeader, sharedRelayFrame.encodeFrameHeader)
  assert.equal(pluginWire.decodeFrameHeader, sharedRelayFrame.decodeFrameHeader)
  assert.equal(pluginPunch.egressTagForIp, sharedIp.egressTagForIp)
  assert.equal(pluginVersions.parseSemver, sharedSemver.parseSemver)
  assert.equal(pluginVersions.compareSemver, sharedSemver.compareSemver)
  assert.equal(pluginVersions.maxSemver, sharedSemver.maxSemver)
  assert.equal(pluginGuidance.MAX_ICE_SERVERS, sharedIce.MAX_ICE_SERVERS)
  assert.equal(pluginGuidance.MAX_ICE_URLS_PER_SERVER, sharedIce.MAX_ICE_URLS_PER_SERVER)
})

test('drift #1: HostedOpenMeta preserves relay IDs and parameterizes legacy format and 4096B cap', async () => {
  const gwHosted = (await loadGatewayDistIfBuilt('pwa-tunnel/protocol.js')) ?? sharedHostedPwa

  assert.deepEqual(gwHosted.HostedFrameType, pluginHostedPwa.HostedFrameType)
  for (const key of [
    'HOSTED_MAGIC', 'HOSTED_VERSION', 'HOSTED_HEADER_BYTES', 'HOSTED_MAX_PAYLOAD_BYTES',
    'HOSTED_DEFAULT_WINDOW_BYTES', 'HOSTED_MAX_WINDOW_BYTES', 'HOSTED_CREDIT_THRESHOLD_RATIO',
    'HOSTED_MAX_CONNS_PER_DEVICE', 'HOSTED_OPEN_META_MAX_BYTES',
  ]) {
    assert.equal(gwHosted[key], pluginHostedPwa[key], key)
  }

  const meta = {
    v: 1,
    routeId: '0123456789abcdef0123456789abcdef',
    generation: 3,
    connId: 'conn-12345678',
    sni: 'd-0123456789abcdef.pwa.example.com',
    clientIp: '203.0.113.10',
    transport: 'plain-http',
    ingressRelayId: 'edge-us-west-1',
    homeRelayId: 'home-eu-central-2',
  }
  const initialBytes = Buffer.from('GET / HTTP/1.1\r\nHost: example.com\r\n\r\n')
  const payload = pluginHostedPwa.encodeOpenPayload(meta, initialBytes)
  assert.deepEqual(gwHosted.encodeOpenPayload(meta, initialBytes), payload)

  for (const [sender, receiver] of [[gwHosted, pluginHostedPwa], [pluginHostedPwa, gwHosted]]) {
    const frame = sender.encodeHostedFrame(sender.HostedFrameType.OPEN, 0x12345678, 7, payload)
    const decoded = receiver.decodeHostedFrame(frame)
    assert.ok(decoded)
    assert.equal(decoded.type, sender.HostedFrameType.OPEN)
    assert.equal(decoded.connHash, 0x12345678)
    assert.equal(decoded.streamSeq, 7)
    // Both ends preserve ingressRelayId and homeRelayId without silent field loss.
    assert.deepEqual(receiver.parseOpenPayload(decoded.payload), { meta, initialBytes })
  }

  // Legacy unprefixed 0x7b JSON is rejected by default and accepted when explicitly enabled.
  const legacy = Buffer.from(JSON.stringify(meta), 'utf8')
  assert.equal(pluginHostedPwa.parseOpenPayload(legacy), null)
  assert.equal(gwHosted.parseOpenPayload(legacy), null)
  assert.deepEqual(
    pluginHostedPwa.parseOpenPayload(legacy, { allowLegacyUnprefixed: true }),
    { meta, initialBytes: Buffer.alloc(0) },
  )
  assert.deepEqual(
    gwHosted.parseOpenPayload(legacy, { allowLegacyUnprefixed: true }),
    { meta, initialBytes: Buffer.alloc(0) },
  )

  // Gateway 4096B metadata ceiling is enforced via explicit maxMetaBytes option.
  const oversizedMeta = { ...meta, extra: 'x'.repeat(4096) }
  assert.throws(
    () => gwHosted.encodeOpenPayload(oversizedMeta, undefined, { maxMetaBytes: sharedHostedPwa.HOSTED_OPEN_META_MAX_BYTES }),
    RangeError,
  )
  const padded = pluginHostedPwa.encodeOpenPayload(oversizedMeta)
  assert.ok(pluginHostedPwa.parseOpenPayload(padded))
  assert.equal(
    gwHosted.parseOpenPayload(padded, { maxMetaBytes: sharedHostedPwa.HOSTED_OPEN_META_MAX_BYTES }),
    null,
  )
})

test('drift #2: Peer Ed25519 self-certifying nodeId case policy and empty joinKey rejection are unified', async () => {
  const gwCrypto = (await loadGatewayDistIfBuilt('peer-hub/peer-crypto.js')) ?? sharedPeerCrypto
  const id = pluginPeerCrypto.generatePeerIdentity()
  const upperNodeId = id.nodeId.toUpperCase()
  const upperPubKey = id.publicKeyHex.toUpperCase()

  // Both ends normalize hex case identically for self-certifying nodeId checks.
  assert.equal(pluginPeerCrypto.verifySelfCertifyingNodeId(id.nodeId, id.publicKeyHex), true)
  assert.equal(pluginPeerCrypto.verifySelfCertifyingNodeId(upperNodeId, id.publicKeyHex), true)
  assert.equal(pluginPeerCrypto.verifySelfCertifyingNodeId(upperNodeId, upperPubKey), true)
  assert.equal(gwCrypto.verifySelfCertifyingNodeId(id.nodeId, id.publicKeyHex), true)
  assert.equal(gwCrypto.verifySelfCertifyingNodeId(upperNodeId, id.publicKeyHex), true)
  assert.equal(gwCrypto.verifySelfCertifyingNodeId(upperNodeId, upperPubKey), true)

  // Both ends reject empty string joinKey in verifyJoinKeyProof.
  const networkId = '0123456789abcdef'
  const challengeHex = 'aabbccddeeff00112233445566778899'
  const validProof = pluginPeerCrypto.computeJoinKeyProof({
    joinKey: 'secret-join-key',
    networkId,
    nodeId: id.nodeId,
    challengeHex,
  })
  assert.equal(
    pluginPeerCrypto.verifyJoinKeyProof({
      joinKey: 'secret-join-key',
      networkId,
      nodeId: id.nodeId,
      challengeHex,
      proofHex: validProof,
    }),
    true,
  )
  const gwVerifyJoin = gwCrypto.verifyJoinKeyProofHex ?? gwCrypto.verifyJoinKeyProof
  assert.equal(
    gwVerifyJoin({
      joinKey: 'secret-join-key',
      networkId,
      nodeId: id.nodeId,
      challengeHex,
      proofHex: validProof,
    }),
    true,
  )
  assert.throws(
    () => pluginPeerCrypto.computeJoinKeyProof({ joinKey: '', networkId, nodeId: id.nodeId, challengeHex }),
    TypeError,
  )
  assert.equal(
    pluginPeerCrypto.verifyJoinKeyProof({
      joinKey: '',
      networkId,
      nodeId: id.nodeId,
      challengeHex,
      proofHex: validProof,
    }),
    false,
  )
  assert.equal(
    gwVerifyJoin({
      joinKey: '',
      networkId,
      nodeId: id.nodeId,
      challengeHex,
      proofHex: validProof,
    }),
    false,
  )
})

test('drift #3: 28B relay header supports UDP 1200B default and parameterized 16384B WS jumbo ceiling', async () => {
  const gwRelay = (await loadGatewayDistIfBuilt('peer-hub/relay-frame.js')) ?? sharedRelayFrame

  const header = pluginWire.encodeFrameHeader({
    magic: pluginWire.PEER_FRAME_MAGIC,
    version: pluginWire.PEER_FRAME_VERSION,
    frameType: pluginWire.PeerFrameType.DATA,
    srcNodeId: '01020304',
    dstNodeId: '05060708',
    streamId: 42,
    seq: 99n,
    ack: 7,
  })

  const udpFrame = Buffer.concat([header, Buffer.alloc(1200 - header.length)])
  const jumboFrame = Buffer.concat([header, Buffer.alloc(4096 - header.length)])
  const oversizedFrame = Buffer.concat([header, Buffer.alloc(pluginWire.PEER_WS_MAX_FRAME_BYTES + 1 - header.length)])

  // Default 1200B UDP ceiling accepts 1200B and rejects 4096B.
  const parsedUdp = gwRelay.readRelayHeader(udpFrame)
  assert.deepEqual(parsedUdp, {
    srcNodeId: '01020304',
    dstNodeId: '05060708',
    frameType: pluginWire.PeerFrameType.DATA,
    totalBytes: 1200,
  })
  assert.equal(gwRelay.readRelayHeader(jumboFrame), null)

  // Parameterized WS jumbo ceiling accepts up to PEER_WS_MAX_FRAME_BYTES (16384B) and rejects beyond.
  const parsedJumbo = gwRelay.readRelayHeader(jumboFrame, pluginWire.PEER_WS_MAX_FRAME_BYTES)
  assert.deepEqual(parsedJumbo, {
    srcNodeId: '01020304',
    dstNodeId: '05060708',
    frameType: pluginWire.PeerFrameType.DATA,
    totalBytes: 4096,
  })
  assert.equal(gwRelay.readRelayHeader(oversizedFrame, pluginWire.PEER_WS_MAX_FRAME_BYTES), null)
})

test('drift #4: strict parseIpv4Bytes rejects leading zeros and egressTagForIp matches across ends', async () => {
  const gwEdge = await loadGatewayDistIfBuilt('peer-hub/relay-edge.js')

  assert.deepEqual([...sharedIp.parseIpv4Bytes('203.0.113.10')], [203, 0, 113, 10])
  assert.deepEqual([...sharedIp.parseIpv4Bytes('0.0.0.0')], [0, 0, 0, 0])
  for (const bad of ['01.2.3.4', '1.02.3.4', '1.2.3.00', '1.2.3.256', '1.2.3.-1', '1.2.3. 4', '1.2.3', '0x7f.0.0.1']) {
    assert.equal(sharedIp.parseIpv4Bytes(bad), null, `must reject invalid IPv4: ${bad}`)
    assert.equal(pluginPunch.egressTagForIp(bad), null, `egressTagForIp must reject: ${bad}`)
  }

  for (const sample of ['203.0.113.10', '::ffff:203.0.113.42', '2001:db8:abcd::1']) {
    const tag = pluginPunch.egressTagForIp(sample)
    assert.ok(tag && /^[0-9a-f]{12}$/.test(tag))
    if (gwEdge) {
      assert.equal(gwEdge.egressTagForIp(sample), tag, sample)
    }
  }
})

test('plugin and gateway agree on version parsing, ordering and update selection', async () => {
  const gwVersions = (await loadGatewayDistIfBuilt('update/version.js')) ?? sharedSemver
  const inputs = [
    '0.1.0', '0.2.0', 'v1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-1',
    '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0', '2.5.1+build.9', '2.5.1', 'not-a-version',
  ]
  for (const a of inputs) {
    assert.deepEqual(pluginVersions.parseSemver(a), gwVersions.parseSemver(a), a)
    for (const b of inputs) {
      assert.equal(pluginVersions.compareSemver(a, b), gwVersions.compareSemver(a, b), a + ' vs ' + b)
      assert.equal(pluginVersions.maxSemver(a, b), gwVersions.maxSemver(a, b), a + ' vs ' + b)
    }
  }
})

test('shared $events forward guard enforces strict whitelist shapes for both intercept and relay-server', () => {
  assert.equal(eventsForwardGuard.isEventId('ev-1'), true)
  assert.equal(eventsForwardGuard.isEventId(''), false)
  assert.equal(
    eventsForwardGuard.isForwardableWaterfall({
      type: 'waterfall',
      event: 'approval',
      eventId: 'ev-1',
      agentId: 'ag-1',
      request: { tool: 'bash' },
    }),
    true,
  )
  assert.equal(
    eventsForwardGuard.isForwardableWaterfall({
      type: 'waterfall',
      event: 'approval',
      eventId: 'ev-1',
      agentId: 'ag-1',
      request: { signal: {} },
    }),
    false,
  )
  assert.equal(eventsForwardGuard.isForwardableCancel({ type: 'cancel', eventId: 'ev-1' }), true)
  assert.equal(eventsForwardGuard.isForwardableCancel({ type: 'cancel', eventId: 'ev-1', extra: 1 }), false)

  const parsed = eventsForwardGuard.parseForwardableSessionEmit({
    type: 'emit',
    event: 'agent-preset/selected',
    args: ['sess-1', 'preset-1'],
  })
  assert.ok(parsed)
  assert.equal(parsed.sessionId, 'sess-1')
  assert.deepEqual(parsed.buildFrame(), {
    type: 'emit',
    event: 'agent-preset/selected',
    args: ['sess-1', 'preset-1'],
  })
  assert.deepEqual(parsed.buildVirtualFrame((id) => `zr~s1~${id}`), {
    type: 'emit',
    event: 'agent-preset/selected',
    args: ['zr~s1~sess-1', 'zr~s1~preset-1'],
  })
})
