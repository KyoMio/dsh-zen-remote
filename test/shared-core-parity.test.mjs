// shared-core-parity.test.mjs — Cross-package contract parity & sync gate tests.
// Verifies byte-for-byte parity between root package (lib/) and gateway-server
// (gateway-server/src/shared/*.ts and gateway-server/dist/ when built) for all
// 5 shared core modules, plus tamper-detection of scripts/sync-shared-core.mjs --check.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import * as rootHostedProto from '../lib/hosted-pwa/protocol.js'
import * as rootPeerCrypto from '../lib/peer/crypto.js'
import * as rootPunch from '../lib/peer/punch.js'
import * as rootVersionSync from '../lib/peer/version-sync.js'
import * as rootQr from '../lib/client-data/qr.js'
import * as rootSharedQr from '../lib/shared/qr.js'

import * as gwSharedHostedProto from '../gateway-server/src/shared/hosted-pwa-protocol.ts'
import * as gwSharedPeerCrypto from '../gateway-server/src/shared/peer-crypto-core.ts'
import * as gwSharedEgress from '../gateway-server/src/shared/egress-tag.ts'
import * as gwSharedSemver from '../gateway-server/src/shared/semver.ts'
import * as gwSharedQr from '../gateway-server/src/shared/qr.ts'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SYNC_SCRIPT = path.join(ROOT, 'scripts', 'sync-shared-core.mjs')

async function loadOptionalGatewayDist(relPath) {
  const abs = path.join(ROOT, 'gateway-server', 'dist', relPath)
  if (!fs.existsSync(abs)) return null
  return import(pathToFileURL(abs).href)
}

test('parity: P2P canonical signing payloads (gatewayAuthMessage, joinKeyProofMessage, gatewayLeaveMessage) match byte-for-byte', async () => {
  const gwDistCrypto = await loadOptionalGatewayDist('peer-hub/peer-crypto.js')
  const networkId = '0123456789abcdef'
  const nodeId = 'deadbeef'
  const challengeHex = 'aabbccdd00112233445566778899aabbccdd00112233445566778899aabbccdd'
  const runtimeId = '11223344556677889900aabbccddeeff'
  const timestamp = 1735000000123

  const rootAuth = rootPeerCrypto.gatewayAuthMessage({ networkId, nodeId, challengeHex, timestamp })
  const gwSharedAuth = gwSharedPeerCrypto.buildGatewayAuthMessage({ networkId, nodeId, challengeHex, timestamp })
  assert.equal(Buffer.compare(rootAuth, gwSharedAuth), 0)

  const rootAuthRt = rootPeerCrypto.gatewayAuthMessage({ networkId, nodeId, challengeHex, timestamp, runtimeId })
  const gwSharedAuthRt = gwSharedPeerCrypto.buildGatewayAuthMessage({ networkId, nodeId, challengeHex, timestamp, runtimeId })
  assert.equal(Buffer.compare(rootAuthRt, gwSharedAuthRt), 0)

  const rootJoin = rootPeerCrypto.joinKeyProofMessage({ networkId, nodeId, challengeHex })
  const gwSharedJoin = gwSharedPeerCrypto.buildJoinKeyProofMessage({ networkId, nodeId, challengeHex })
  assert.equal(Buffer.compare(rootJoin, gwSharedJoin), 0)

  const rootLeave = rootPeerCrypto.gatewayLeaveMessage({ networkId, nodeId, timestamp })
  const gwSharedLeave = gwSharedPeerCrypto.buildGatewayLeaveMessage({ networkId, nodeId, timestamp })
  assert.equal(Buffer.compare(rootLeave, gwSharedLeave), 0)

  const identity = rootPeerCrypto.generatePeerIdentity()
  assert.equal(rootPeerCrypto.verifySelfCertifyingNodeId(identity.nodeId, identity.publicKeyHex), true)
  assert.equal(gwSharedPeerCrypto.verifySelfCertifyingNodeId(identity.nodeId, identity.publicKeyHex), true)
  assert.equal(gwSharedPeerCrypto.verifySelfCertifyingNodeId('00000000', identity.publicKeyHex), false)

  if (gwDistCrypto !== null) {
    assert.equal(Buffer.compare(rootAuth, gwDistCrypto.gatewayAuthMessage(networkId, nodeId, challengeHex, timestamp)), 0)
    assert.equal(
      Buffer.compare(rootAuthRt, gwDistCrypto.gatewayAuthMessage(networkId, nodeId, challengeHex, timestamp, runtimeId)),
      0,
    )
    assert.equal(Buffer.compare(rootJoin, gwDistCrypto.joinKeyProofMessage(networkId, nodeId, challengeHex)), 0)
    assert.equal(Buffer.compare(rootLeave, gwDistCrypto.gatewayLeaveMessage(networkId, nodeId, timestamp)), 0)
  }
})

test('parity: Hosted PWA frame codec & parseOpenPayload (including ingressRelayId/homeRelayId & boundaries) match byte-for-byte', async () => {
  const gwDistProto = await loadOptionalGatewayDist('pwa-tunnel/protocol.js')
  const impls = [rootHostedProto, gwSharedHostedProto, ...(gwDistProto ? [gwDistProto] : [])]

  const metaWithRelays = {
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
  const initialBytes = Buffer.from('GET / HTTP/1.1\r\nHost: example.com\r\n\r\n', 'utf8')

  const rootOpen = rootHostedProto.encodeOpenPayload(metaWithRelays, initialBytes)
  const rootFrame = rootHostedProto.encodeHostedFrame(rootHostedProto.HostedFrameType.OPEN, 0x12345678, 7, rootOpen)

  for (const impl of impls) {
    const encodedOpen = impl.encodeOpenPayload(metaWithRelays, initialBytes)
    assert.equal(Buffer.compare(encodedOpen, rootOpen), 0)

    const encodedFrame = impl.encodeHostedFrame(impl.HostedFrameType.OPEN, 0x12345678, 7, encodedOpen)
    assert.equal(Buffer.compare(encodedFrame, rootFrame), 0)

    const decodedFrame = impl.decodeHostedFrame(rootFrame)
    assert.ok(decodedFrame !== null)
    assert.equal(decodedFrame.type, rootHostedProto.HostedFrameType.OPEN)
    assert.equal(decodedFrame.connHash, 0x12345678)
    assert.equal(decodedFrame.streamSeq, 7)
    assert.equal(Buffer.compare(decodedFrame.payload, rootOpen), 0)

    const parsed = impl.parseOpenPayload(rootOpen)
    assert.ok(parsed !== null)
    assert.deepEqual(parsed.meta, metaWithRelays)
    assert.equal(Buffer.compare(parsed.initialBytes, initialBytes), 0)

    // Legacy unprefixed JSON compatibility
    const legacyBuf = Buffer.from(JSON.stringify(metaWithRelays), 'utf8')
    const parsedLegacy = impl.parseOpenPayload(legacyBuf)
    assert.ok(parsedLegacy !== null)
    assert.deepEqual(parsedLegacy.meta, metaWithRelays)
    assert.equal(parsedLegacy.initialBytes.length, 0)

    // Invalid relay IDs must be rejected
    for (const badRelayId of ['', 'UPPER', '-leading', 'has space', 'a'.repeat(49)]) {
      const badIngress = Buffer.from(JSON.stringify({ ...metaWithRelays, ingressRelayId: badRelayId }), 'utf8')
      const badHome = Buffer.from(JSON.stringify({ ...metaWithRelays, homeRelayId: badRelayId }), 'utf8')
      assert.equal(impl.parseOpenPayload(badIngress), null)
      assert.equal(impl.parseOpenPayload(badHome), null)
    }

    // jsonLen > 4096 must be rejected for both prefixed and unprefixed payloads
    const oversizedJson = Buffer.from(
      JSON.stringify({ ...metaWithRelays, extra: 'x'.repeat(4200) }),
      'utf8',
    )
    assert.ok(oversizedJson.length > 4096)
    const oversizedPrefixed = Buffer.alloc(2 + oversizedJson.length)
    oversizedPrefixed.writeUInt16BE(oversizedJson.length, 0)
    oversizedJson.copy(oversizedPrefixed, 2)
    assert.equal(impl.parseOpenPayload(oversizedPrefixed), null)
    assert.equal(impl.parseOpenPayload(oversizedJson), null)
  }
})

test('parity: egressTagForIp matches across root and gateway-server', async () => {
  const gwDistEdge = await loadOptionalGatewayDist('peer-hub/relay-edge.js')
  const samples = [
    '203.0.113.5',
    '203.0.113.200',
    '198.51.100.7',
    '::ffff:203.0.113.42',
    '2001:db8:abcd::1',
    '[2001:db8:abcd::99]',
    'fe80::1%eth0',
    'invalid',
    '',
    null,
    undefined,
  ]
  for (const sample of samples) {
    const a = rootPunch.egressTagForIp(sample)
    const b = gwSharedEgress.egressTagForIp(sample)
    assert.equal(a, b, `egressTagForIp mismatch for ${String(sample)}`)
    if (gwDistEdge !== null) {
      assert.equal(a, gwDistEdge.egressTagForIp(sample), `dist egressTagForIp mismatch for ${String(sample)}`)
    }
  }
})

test('parity: parseSemver, compareSemver, and maxSemver match across root and gateway-server', async () => {
  const gwDistVersion = await loadOptionalGatewayDist('update/version.js')
  const pairs = [
    ['0.1.0', '0.2.0'],
    ['0.2.0', '0.1.0'],
    ['0.2.0', '0.2.0'],
    ['v1.0.0-alpha', '1.0.0-alpha.1'],
    ['1.0.0-alpha.1', '1.0.0-1'],
    ['1.0.0-1', '1.0.0-alpha'],
    ['1.0.0-alpha.1', '1.0.0-alpha.beta'],
    ['1.0.0-beta', '1.0.0'],
    ['2.5.1+build.9', '2.5.1'],
    ['not-a-version', '1.0.0'],
  ]
  for (const [a, b] of pairs) {
    assert.equal(rootVersionSync.compareSemver(a, b), gwSharedSemver.compareSemver(a, b))
    assert.deepEqual(rootVersionSync.parseSemver(a), gwSharedSemver.parseSemver(a))
    if (gwDistVersion !== null) {
      assert.equal(rootVersionSync.compareSemver(a, b), gwDistVersion.compareSemver(a, b))
      assert.deepEqual(rootVersionSync.parseSemver(a), gwDistVersion.parseSemver(a))
    }
  }
  const candidates = ['v0.2.0-rc.1', null, '0.2.0', '0.1.9', undefined, 'bad']
  assert.equal(rootVersionSync.maxSemver(...candidates), gwSharedSemver.maxSemver(...candidates))
  if (gwDistVersion !== null) {
    assert.equal(rootVersionSync.maxSemver(...candidates), gwDistVersion.maxSemver(...candidates))
  }
})

test('parity: QR matrix and PNG data URL output match byte-for-byte across root and gateway-server', async () => {
  const gwDistQr = await loadOptionalGatewayDist('web/qr-svg.js')
  const payloads = [
    'a',
    'HELLO',
    'https://dsh.example.com',
    'https://d-c9e50f7a1a0524b7.pwa.example.test/lan-gate/hosted/redeem?ticket=53d5f4c105a40bcda5da9baa64bf12dc547f3a8c1e48fa30',
    'y'.repeat(192),
  ]
  for (const text of payloads) {
    const rootMat = rootQr.qrMatrix(text)
    const gwSharedMat = gwSharedQr.qrMatrix(text)
    assert.ok(rootMat !== null)
    assert.deepEqual(rootMat, gwSharedMat)

    const rootPng = rootQr.qrPngDataUrl(text, { scale: 4, margin: 2 })
    const gwSharedPng = gwSharedQr.qrPngDataUrl(text, { scale: 4, margin: 2 })
    assert.equal(rootPng, gwSharedPng)

    if (gwDistQr !== null) {
      assert.deepEqual(rootMat, gwDistQr.qrMatrix(text))
      assert.equal(rootPng, gwDistQr.qrPngDataUrl(text, { scale: 4, margin: 2 }))
    }
  }

  // Versions 9-13 parity on the underlying shared encoder
  const longPayload = 'z'.repeat(300)
  assert.deepEqual(rootSharedQr.qrMatrix(longPayload), gwSharedQr.qrMatrix(longPayload))
  assert.equal(rootSharedQr.qrPngDataUrl(longPayload, { scale: 3, margin: 2 }), gwSharedQr.qrPngDataUrl(longPayload, { scale: 3, margin: 2 }))
})

test('sync gate: scripts/sync-shared-core.mjs --check passes on repo and fails non-zero on single-side tamper', () => {
  const repoCheck = spawnSync(process.execPath, [SYNC_SCRIPT, '--check'], { encoding: 'utf8' })
  assert.equal(repoCheck.status, 0, repoCheck.stderr)

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-shared-sync-'))
  try {
    fs.cpSync(path.join(ROOT, 'shared'), path.join(tmpRoot, 'shared'), { recursive: true })

    const gen = spawnSync(process.execPath, [SYNC_SCRIPT, '--root', tmpRoot], { encoding: 'utf8' })
    assert.equal(gen.status, 0, gen.stderr)

    const okCheck = spawnSync(process.execPath, [SYNC_SCRIPT, '--check', '--root', tmpRoot], { encoding: 'utf8' })
    assert.equal(okCheck.status, 0, okCheck.stderr)

    // Tamper root mirror
    const rootMirror = path.join(tmpRoot, 'src', 'shared', 'semver.ts')
    fs.appendFileSync(rootMirror, '\n// tampered\n', 'utf8')
    const failRoot = spawnSync(process.execPath, [SYNC_SCRIPT, '--check', '--root', tmpRoot], { encoding: 'utf8' })
    assert.notEqual(failRoot.status, 0)
    assert.match(failRoot.stderr, /src\/shared\/semver\.ts/)

    // Restore and tamper gateway mirror
    const restore = spawnSync(process.execPath, [SYNC_SCRIPT, '--root', tmpRoot], { encoding: 'utf8' })
    assert.equal(restore.status, 0, restore.stderr)

    const gwMirror = path.join(tmpRoot, 'gateway-server', 'src', 'shared', 'hosted-pwa-protocol.ts')
    fs.appendFileSync(gwMirror, '\n// drifted\n', 'utf8')
    const failGw = spawnSync(process.execPath, [SYNC_SCRIPT, '--check', '--root', tmpRoot], { encoding: 'utf8' })
    assert.notEqual(failGw.status, 0)
    assert.match(failGw.stderr, /gateway-server\/src\/shared\/hosted-pwa-protocol\.ts/)
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
})
